#!/usr/bin/env bash
# [대상] CE → EE 전환(같은 버전) 후 공식 업그레이드 경로의 stop을 차례로 설치
#  - 근거: docs.gitlab.com/update/convert_to_ee/package, update/package, update/upgrade_paths, update/background_migrations
#  - /etc/gitlab/skip-auto-backup 생성(패키지 업그레이드 때 자동 DB 백업 생략. 전체 백업은 원본 묶음(S3 또는 소스 /BACKUP/migration)으로 대신함)
#  - stop마다: 사전 가드(git_data_dirs 전환·Mattermost·PostgreSQL 버전) → RPM 준비(cache/사전 내려받기) → dnf install gitlab-ee-<ver>
#    (패키지 스크립트의 gitlab-ctl upgrade가 PG 자동 업그레이드·reconfigure·DB 마이그레이션·재시작 실행)
#    → 응답 대기·미적용 마이그레이션 확인 → batched background migration 완료 대기 → 단계 사이 수치 확인
#  - 18.x 첫 stop 전: git_data_dirs → gitaly['configuration'] storage 전환(같은 경로) 후 HEAD·수치 재확인
#  - 구간별 소요: 설치 출력에 줄마다 시각을 붙여 gitlab-ctl upgrade 로그 문구 기준으로 나눔(phase_times)
#  - BBM 대기: 19.5 이상은 gitlab-rake gitlab:background_migrations:wait, 그 이전은 gitlab-psql 폴링(status NOT IN (3,6) 0행)
#  - 재실행: 현재 설치 버전 이하 stop은 건너뜀. 단계별 소요 시간은 $STATE_DIR/upgrade-timings.tsv
#  - 승인 1회: 첫 패키지 변경 전
set -Eeuo pipefail
. "$(dirname "$0")/lib.sh"
init_step 03-upgrade
require_root
require_cmds gitlab-ctl gitlab-rake gitlab-psql
[ -f "$STATE_DIR/02-restore.done" ] || die "복원(02-restore) 완료 전에는 업그레이드하지 않음"

TIMINGS="$STATE_DIR/upgrade-timings.tsv"
# 열: 내려받기(대기 초, 출처) / 패키지 풀기 / gitlab-ctl upgrade 앞부분(PG 실행 파일 확인 + PostgreSQL 자동 업그레이드)
#     / reconfigure(DB 마이그레이션 포함) / 그중 DB 마이그레이션 / 서비스 재시작 / 헬스체크·미적용 마이그레이션 확인 / BBM 대기 / 수치 확인
HDR='step\tfrom\tto\tdl_s\tdl_src\tpkg_s\tpre_pg_s\treconf_s\tmigrate_s\trestart_s\thealth_s\tbbm_s\tcounts\ttotal_s\tpg\tfinished_at'
if [ ! -s "$TIMINGS" ] || ! head -1 "$TIMINGS" | grep -q dl_src; then
  [ -s "$TIMINGS" ] && mv "$TIMINGS" "$TIMINGS.old-$(date +%s)"
  printf "$HDR\n" > "$TIMINGS"
fi

# dnf 출력(줄마다 epoch)에서 구간별 소요 계산. gitlab-ctl upgrade(omnibus-ctl/upgrade.rb)의 로그 문구를 경계로 씀
#  t0 시작 → "Checking PostgreSQL executables"(패키지 풀기 끝) → "Shutting down all GitLab services"(PG 자동 업그레이드 끝)
#  → "Reconfigure GitLab to apply migrations" → "Restarting previously running"(reconfigure 끝) → 끝
#  DB 마이그레이션: reconfigure 안 "Recipe: gitlab::database_migrations" 부터 다음 "Recipe:" 까지
phase_times() { # $1=출력 파일 $2=시작 epoch $3=끝 epoch → "pkg pre reconf migrate restart" (없는 구간은 -)
  awk -v t0="$2" -v t9="$3" '
    function first(k, t) { if (!(k in T)) T[k] = t }
    { t = $1 }
    /Checking PostgreSQL executables/           { first("chk", t) }
    /Shutting down all GitLab services except/  { first("shut", t) }
    /Reconfigure GitLab to apply migrations/    { first("rec", t) }
    /Restarting previously running GitLab/      { first("rst", t) }
    /Recipe: gitlab::database_migrations/       { first("mig", t); inmig = 1; next }
    inmig && /Recipe: / { first("mige", t); inmig = 0 }
    END {
      d = "-"
      pkg = ("chk" in T) ? T["chk"] - t0 : d
      pre = (("chk" in T) && ("shut" in T)) ? T["shut"] - T["chk"] : d
      rec = (("rec" in T) && ("rst" in T)) ? T["rst"] - T["rec"] : d
      mig = ("mig" in T) ? ((("mige" in T) ? T["mige"] : (("rst" in T) ? T["rst"] : t9)) - T["mig"]) : d
      rst = ("rst" in T) ? t9 - T["rst"] : d
      if (pkg == d) pkg = t9 - t0
      print pkg, pre, rec, mig, rst
    }' "$1"
}

# 단계 사이 빠른 수치 확인: 소스 기준과 다르면 중단(users_total은 봇 생성 가능 → 제외, ERR는 경고)
quick_counts() {
  local base="$STATE_DIR/baseline/counts.tsv" cur k v t bad=0 err=0
  [ -f "$base" ] || { echo "기준없음"; return 0; }
  cur=$(collect_counts)
  while IFS=$'\t' read -r k v; do
    [ "$k" = users_total ] && continue
    t=$(echo "$cur" | awk -F'\t' -v k="$k" '$1==k{print $2}')
    if [ "$t" = ERR ] || [ "$v" = ERR ]; then err=$((err+1)); warn "수치 $k 수집 실패(스키마 변경 가능)" >&2
    elif [ "$v" != "$t" ]; then bad=$((bad+1)); warn "수치 불일치 $k: 소스 $v, 현재 $t" >&2; fi
  done < "$base"
  [ "$bad" = 0 ] || die "단계 사이 수치 불일치 ${bad}건 → 업그레이드 중단"
  echo "OK$( [ "$err" = 0 ] || echo "(ERR$err)")"
}

# RPM 사전 내려받기(백그라운드): 남은 stop RPM 중 없는 것을 RPM_PREFETCH_DIR로 받음(packages.gitlab.com)
#  - 설치 직전 rpm -K 서명 확인으로 무결성 확인. 설치가 끝난 RPM은 지움(디스크 절약)
PREFETCH_PID=""
prefetch_start() { # 인자: ed:ver ...
  [ -n "$RPM_PREFETCH_DIR" ] || return 0
  mkdir -p "$RPM_PREFETCH_DIR"; chmod 700 "$RPM_PREFETCH_DIR"
  local list=() s
  for s in "$@"; do [ -n "$(rpm_local ee "${s#ee:}")" ] || list+=("${s#ee:}"); done
  [ ${#list[@]} -gt 0 ] || { log "RPM 사전 내려받기: 모두 이미 있음"; return 0; }
  log "RPM 사전 내려받기 시작(백그라운드): ${list[*]} → $RPM_PREFETCH_DIR"
  (
    for v in "${list[@]}"; do
      f=$(rpm_file ee "$v"); t=$(date +%s)
      if timeout 3600 curl -fsSL --retry 5 --retry-delay 10 -o "$RPM_PREFETCH_DIR/$f.part" "$(rpm_url ee "$v")"; then
        mv "$RPM_PREFETCH_DIR/$f.part" "$RPM_PREFETCH_DIR/$f"
        echo "$(ts) $v $(( $(date +%s) - t ))s" >> "$RPM_PREFETCH_DIR/prefetch.log"
      else
        rm -f "$RPM_PREFETCH_DIR/$f.part"; echo "$(ts) $v FAIL" >> "$RPM_PREFETCH_DIR/prefetch.log"
      fi
    done
  ) > /dev/null 2>&1 &
  PREFETCH_PID=$!
}
# 이 stop의 RPM이 준비될 때까지 대기. 출력: "대기초 출처"
rpm_wait() { # $1=ver
  local f t0; t0=$(date +%s); f=$(rpm_file ee "$1")
  [ -n "${RPM_DIR:-}" ] && [ -f "$RPM_DIR/$f" ] && { echo "0 cache"; return 0; }
  if [ -n "$PREFETCH_PID" ]; then
    while [ ! -f "$RPM_PREFETCH_DIR/$f" ] && kill -0 "$PREFETCH_PID" 2>/dev/null; do sleep 5; done
    [ -f "$RPM_PREFETCH_DIR/$f" ] && { echo "$(( $(date +%s) - t0 )) prefetch"; return 0; }
  fi
  [ -n "${RPM_PREFETCH_DIR:-}" ] && [ -f "$RPM_PREFETCH_DIR/$f" ] && { echo "0 prefetch"; return 0; }
  echo "- dnf"   # 저장소 설치: 내려받기가 pkg_s에 포함됨
}

pg_major() { psql_q "SHOW server_version" | cut -d. -f1; }
active_rb() { grep -E "$1" /etc/gitlab/gitlab.rb | grep -vE '^\s*#' || true; }

# 미완료 batched background migration 목록(status 3=finished, 6=finalized 제외. 4=failed)
BBM_SQL="SELECT id, job_class_name, table_name, column_name, status FROM batched_background_migrations WHERE status NOT IN (3, 6) ORDER BY id"
wait_bbm() {
  local v t0 rows nfail left last=0
  v=$(installed_version); t0=$(date +%s)
  if ver_ge "$v" 19.5.0; then
    log "BBM 대기: gitlab-rake gitlab:background_migrations:wait (최대 ${BBM_WAIT_TIMEOUT}s)"
    local try
    for try in 1 2; do   # 공식 문서: 일시적 DB 오류는 잡지 않으므로 태스크 전체를 다시 실행
      left=$(( BBM_WAIT_TIMEOUT - ($(date +%s) - t0) )); [ "$left" -gt 0 ] || die "BBM 대기 시간 초과"
      if BATCHED_MIGRATIONS_WAIT_INTERVAL_SECONDS="$BBM_POLL_INTERVAL" timeout "$left" gitlab-rake gitlab:background_migrations:wait; then break; fi
      rows=$(psql_q "$BBM_SQL")
      [ -z "$(echo "$rows" | awk -F'\t' '$5==4')" ] || { echo "$rows"; die "실패(failed) 상태 BBM 있음 → 공식 문서의 재시도/finalize 절차 필요"; }
      [ "$try" = 1 ] || die "gitlab:background_migrations:wait 실패"
      warn "wait 태스크 실패 → 1회 재시도"
    done
  else
    log "BBM 대기: gitlab-psql 폴링 (최대 ${BBM_WAIT_TIMEOUT}s, ${BBM_POLL_INTERVAL}s 간격)"
    while :; do
      rows=$(psql_q "$BBM_SQL")
      [ -z "$rows" ] && break
      nfail=$(echo "$rows" | awk -F'\t' '$5==4' | wc -l)
      [ "$nfail" = 0 ] || { echo "$rows" | sed 's/^/    /'; die "실패(failed) 상태 BBM ${nfail}건 → 공식 문서의 재시도/finalize 절차 필요"; }
      if [ $(( $(date +%s) - last )) -ge 300 ]; then
        log "BBM 미완료 $(echo "$rows" | wc -l)건 (경과 $(( $(date +%s) - t0 ))s)"; echo "$rows" | head -5 | sed 's/^/    /'; last=$(date +%s)
      fi
      [ $(( $(date +%s) - t0 )) -lt "$BBM_WAIT_TIMEOUT" ] || die "BBM 대기 시간 초과"
      sleep "$BBM_POLL_INTERVAL"
    done
  fi
  log "BBM 완료 확인: 미완료 0건 ($(( $(date +%s) - t0 ))s)"
  BBM_SEC=$(( $(date +%s) - t0 ))
}

# 미적용(down) DB 마이그레이션이 있으면 reconfigure로 다시 적용 후 재확인
check_migrations() {
  local out; out=$(mktemp "$WORK_DIR/migstat.XXXXXX")
  timeout 1800 gitlab-rake db:migrate:status > "$out" 2>&1 || { tail -20 "$out"; rm -f "$out"; die "db:migrate:status 실패"; }
  local down; down=$(grep -cE '^\s*down\s' "$out" || true)
  if [ "$down" != 0 ]; then
    warn "미적용 마이그레이션 ${down}건 → gitlab-ctl reconfigure로 적용"
    timeout 3600 gitlab-ctl reconfigure > "$LOG_DIR/03-reconfigure-fix.out" 2>&1 || { tail -40 "$LOG_DIR/03-reconfigure-fix.out"; die "reconfigure 실패"; }
    timeout 1800 gitlab-rake db:migrate:status > "$out" 2>&1
    down=$(grep -cE '^\s*down\s' "$out" || true)
    [ "$down" = 0 ] || { grep -E '^\s*down\s' "$out" | head; rm -f "$out"; die "미적용 마이그레이션 남음"; }
  fi
  rm -f "$out"
  log "DB 마이그레이션: 미적용 0건"
}

# git_data_dirs → gitaly['configuration'] storage 전환 (18.0에서 git_data_dirs 제거, 공식 문서 gitlab_18_changes)
#  - 공식 문서: 새 형식 path에는 /repositories 접미사를 붙여야 함(예전엔 내부에서 붙였음)
#  - 렌더된 Gitaly 실제 경로(config.toml)를 그대로 쓰므로 저장소 위치는 바뀌지 않음
#  - 전환 후 reconfigure → 프로젝트 HEAD를 소스 기준과 다시 비교해 저장소가 그대로 보이는지 확인
convert_git_data_dirs() {
  grep -vE '^\s*#' /etc/gitlab/gitlab.rb | grep -qE "^\s*gitaly\['configuration'\]" \
    && die "gitlab.rb에 gitaly['configuration']이 이미 있음 → storage 항목을 수동으로 합칠 것"
  local paths n; paths=$(gitaly_storage_paths); n=$(echo "$paths" | grep -c . || true)
  [ "$n" = 1 ] || die "저장소가 ${n}개(다중 저장소는 수동 전환 필요): $paths"
  log "git_data_dirs → gitaly['configuration'] storage 전환 (default → $paths)"
  CONV_T0=$(date +%s)
  cp -p /etc/gitlab/gitlab.rb "/etc/gitlab/gitlab.rb.pre-gitaly-storage-$(date +%s)"
  local t; t=$(mktemp_secret)
  awk '
    /^[[:space:]]*git_data_dirs[[:space:]]*\(/ {skip=1}
    skip { print "# [gitlab-migration: 18.0 전 storage 형식으로 전환] " $0; if ($0 ~ /^[[:space:]]*\}[[:space:]]*\)/) skip=0; next }
    { print }' /etc/gitlab/gitlab.rb > "$t"
  printf "\n# gitlab-migration: git_data_dirs 대체 (%s)\ngitaly['configuration'] = {\n  storage: [\n    {\n      name: 'default',\n      path: '%s',\n    },\n  ],\n}\n" "$(ts)" "$paths" >> "$t"
  install -m 600 -o root -g root "$t" /etc/gitlab/gitlab.rb
  timeout 3600 gitlab-ctl reconfigure > "$LOG_DIR/03-reconfigure-gitaly-storage.out" 2>&1 \
    || { tail -40 "$LOG_DIR/03-reconfigure-gitaly-storage.out"; die "reconfigure 실패(gitaly storage 전환)"; }
  gitlab-ctl restart gitaly >/dev/null; gitlab-ctl restart puma >/dev/null || true
  [ "$(gitaly_storage_paths)" = "$paths" ] || die "전환 후 Gitaly 경로가 다름: $(gitaly_storage_paths)"
  wait_ready
  if [ -f "$STATE_DIR/baseline/refs.tsv" ]; then
    local r; r=$(mktemp "$WORK_DIR/refs.XXXXXX")
    timeout 1800 gitlab-rails runner "$REFS_RUBY" > "$r"
    if diff -q <(sort "$STATE_DIR/baseline/refs.tsv") <(sort "$r") >/dev/null; then log "전환 후 프로젝트 HEAD $(wc -l < "$r")개 소스와 일치"
    else rm -f "$r"; die "전환 후 프로젝트 HEAD 불일치 → /etc/gitlab/gitlab.rb.pre-gitaly-storage-* 로 되돌려 확인"; fi
    rm -f "$r"
  fi
  local depre='deprecat.*git_data_dirs|git_data_dirs.*(deprecat|removed|no longer)'
  grep -qiE "$depre" "$LOG_DIR/03-reconfigure-gitaly-storage.out" \
    && warn "reconfigure 출력에 git_data_dirs 폐기 경고 남음: $(grep -iE -m1 "$depre" "$LOG_DIR/03-reconfigure-gitaly-storage.out" | cut -c1-160)" \
    || log "reconfigure 출력에 git_data_dirs 폐기 경고 없음(레시피 이름 gitaly::git_data_dirs는 정상)"
  local rs; rs=$(timeout 600 gitlab-rails runner 'puts Gitlab.config.repositories.storages.keys.join(",")' 2>/dev/null || echo ?)
  log "Rails 저장소 목록: $rs, Gitaly config.toml: $(gitaly_storage_paths)"
  printf '%s\t%s\t%s\t-\t-\t-\t-\t%s\t-\t-\t-\t-\t%s\t%s\t%s\t%s\n' gitaly-storage "$(installed_gitlab)" "$(installed_gitlab)" \
    "$(( $(date +%s) - CONV_T0 ))" "$(quick_counts)" "$(( $(date +%s) - CONV_T0 ))" "$(psql_q 'SHOW server_version')" "$(ts)" >> "$TIMINGS"
  mark_done 03-gitaly-storage
}

# ---- 계획 ----
cur_ed=$(installed_edition); cur_ver=$(installed_version)
[ -n "$cur_ver" ] || die "GitLab 미설치"
steps=()
[ "$cur_ed" = ce ] && steps+=("ee:$cur_ver")
prev=0
for v in $UPGRADE_PATH; do
  ver_ge "$v" "$prev" && [ "$v" != "$prev" ] || die "UPGRADE_PATH가 오름차순이 아님: $UPGRADE_PATH"
  prev=$v
  if [ "$cur_ed $cur_ver" = "ee $v" ] && [ ! -f "$STATE_DIR/03-upgrade-ee-$v.done" ]; then
    # 지난 실행이 패키지 설치 뒤 gitlab-ctl upgrade 전에 끊김 → 이 stop은 upgrade부터 이어서
    log "이어서 진행: $v (패키지는 설치됐으나 완료 표시 없음 → gitlab-ctl upgrade부터)"; steps+=("ee:$v"); RESUME_VER=$v
  elif ver_ge "$cur_ver" "$v"; then log "건너뜀(이미 지난 stop): $v (현재 $cur_ed $cur_ver)"; else steps+=("ee:$v"); fi
done
log "현재 $cur_ed $cur_ver, PostgreSQL $(pg_major), 남은 단계: ${steps[*]:-(없음)}"
# 17.1.8 stop 필요 여부(공식 문서: ci_pipeline_messages 150만 행 초과 인스턴스)
pmsg=$(. "$STATE_DIR/baseline/backup-meta.env" 2>/dev/null; echo "${SRC_CI_PIPELINE_MESSAGES:-}")
if [[ "$pmsg" =~ ^[0-9]+$ ]] && [ "$pmsg" -gt 1500000 ] && [[ " $UPGRADE_PATH " != *" 17.1.8 "* ]] && ! ver_ge "$cur_ver" 17.1.8; then
  die "ci_pipeline_messages ${pmsg}행 > 150만 → UPGRADE_PATH 맨 앞에 17.1.8 추가 필요"
fi

touch /etc/gitlab/skip-auto-backup
[ ! -f /etc/gitlab/disable-postgresql-upgrade ] || warn "/etc/gitlab/disable-postgresql-upgrade 있음 → 17.11·18.11의 PostgreSQL 자동 업그레이드가 일어나지 않음"

if [ ${#steps[@]} -eq 0 ]; then
  wait_bbm; check_migrations
  lock_gitlab_pkg
  log "모든 stop 완료 상태(현재 $cur_ed $cur_ver)"; mark_done 03-upgrade; exit 0
fi
confirm "업그레이드 시작: $cur_ed $cur_ver → ${steps[*]} (${#steps[@]}단계, 단계마다 서비스 재시작)"

log "시작 전 BBM·마이그레이션 확인"
wait_bbm
# 이어서 진행하는 stop이 있으면 그 stop의 gitlab-ctl upgrade가 마이그레이션을 돌리므로 여기선 건너뜀(소요 시간을 그 stop에 기록)
[ -n "${RESUME_VER:-}" ] || check_migrations
prefetch_start "${steps[@]}"
UPG_T0=$(date +%s)
# 이 스크립트가 만든 skip-auto-reconfigure는 실패해도 지움(남으면 이후 패키지 설치가 reconfigure를 건너뜀)
[ ! -e /etc/gitlab/skip-auto-reconfigure ] || die "/etc/gitlab/skip-auto-reconfigure가 이미 있음 → 의도한 것인지 확인 후 지우고 재실행"
SKIP_MADE=""
trap '_rc=$?; [ -n "$SKIP_MADE" ] && rm -f /etc/gitlab/skip-auto-reconfigure; [ -n "$PREFETCH_PID" ] && kill "$PREFETCH_PID" 2>/dev/null; _on_exit $_rc' EXIT

for s in "${steps[@]}"; do
  ver=${s#ee:}
  from="$(installed_edition) $(installed_version)"
  T0=$(date +%s)
  log "===== 단계 $s (현재 $from) ====="
  # 사전 가드 (공식 버전별 변경 사항)
  if ver_ge "$ver" 18.0.0 && ! ver_ge "$(installed_version)" 18.0.0; then
    [ -z "$(active_rb 'git_data_dirs')" ] || convert_git_data_dirs
    [ -z "$(active_rb 'git_data_dirs')" ] || die "18.0 전에 git_data_dirs를 gitaly['configuration'] 저장소 설정으로 옮겨야 함(gitlab_18_changes)"
    pgv=$(psql_q "SHOW server_version" | awk '{print $1}')
    ver_ge "$pgv" 16.5 || die "18.0 이상은 PostgreSQL 16.5 이상 필요(gitlab_18_changes, 현재 $pgv). 17.11.x 자동 업그레이드 확인 또는 gitlab-ctl pg-upgrade -V 16 후 재실행"
  fi
  if ver_ge "$ver" 19.0.0 && ! ver_ge "$(installed_version)" 19.0.0; then
    [ -z "$(active_rb "^\s*(mattermost\[|mattermost_external_url|mattermost_nginx)")" ] || die "19.0 전에 gitlab.rb의 mattermost 설정 제거 필요(gitlab_19_changes)"
    [ "$(pg_major)" -ge 17 ] || die "19.0 이상은 PostgreSQL 17 이상 필요(현재 $(pg_major)). gitlab-ctl pg-upgrade -V 17 후 재실행"
  fi

  read -r dl_s dl_src <<< "$(rpm_wait "$ver")"
  log "RPM 준비: ${dl_src} (대기 ${dl_s}s)"
  # 구간을 나눠 재려고 패키지 풀기와 gitlab-ctl upgrade를 분리함
  #  - dnf는 스크립트 출력을 끝에 한꺼번에 내보내 시각을 알 수 없음 → skip-auto-reconfigure로 패키지만 설치
  #    (RPM posttrans가 부르는 gitlab-ctl upgrade가 이 파일을 보고 바로 끝남, omnibus-ctl/upgrade.rb)
  #  - 그 다음 파일을 지우고 posttrans와 같은 명령(gitlab-ctl upgrade)을 직접 실행: PG 자동 업그레이드·reconfigure(DB 마이그레이션)·재시작
  out="$LOG_DIR/03-install-ee-$ver.out"; up_out="$LOG_DIR/03-upgrade-ee-$ver.out"
  t0=$(date +%s)
  if [ "$(installed_gitlab)" = "ee $ver" ] && [ "$ver" = "${RESUME_VER:-}" ]; then
    log "패키지 이미 설치됨(지난 실행) → 설치 건너뛰고 gitlab-ctl upgrade 실행"; dl_src=installed
    t1=$(date +%s); pkg_s="-"
  else
    touch /etc/gitlab/skip-auto-reconfigure; SKIP_MADE=1
    pkg_install ee "$ver" "$out"
    rm -f /etc/gitlab/skip-auto-reconfigure; SKIP_MADE=""
    t1=$(date +%s); pkg_s=$(( t1 - t0 ))
  fi
  [ "$(installed_gitlab)" = "ee $ver" ] || die "설치 후 버전 불일치: $(installed_gitlab)"
  EXTERNAL_URL="$EXTERNAL_URL" timeout "$PKG_TIMEOUT" gitlab-ctl upgrade 2>&1 | ts_lines > "$up_out" \
    || { tail -40 "$up_out" | cut -d' ' -f2-; die "gitlab-ctl upgrade 실패(전체: $up_out)"; }
  t2=$(date +%s)
  read -r _ pre_s reconf_s mig_s rst_s <<< "$(phase_times "$up_out" "$t1" "$t2")"
  install_s=$(( t2 - t0 ))
  log "설치 구간: 패키지 ${pkg_s}s, PG 확인·자동 업그레이드 ${pre_s}s, reconfigure ${reconf_s}s(DB 마이그레이션 ${mig_s}s), 재시작 ${rst_s}s, 합 ${install_s}s"
  t0=$(date +%s); wait_ready; check_migrations; health_s=$(( $(date +%s) - t0 ))
  wait_bbm; bbm_s=$BBM_SEC
  cnt=$(quick_counts); log "단계 사이 수치 확인: $cnt"
  [ "$dl_src" = prefetch ] && rm -f "$RPM_PREFETCH_DIR/$(rpm_file ee "$ver")"
  pg=$(psql_q "SHOW server_version")
  total=$(( $(date +%s) - T0 ))
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$s" "$from" "ee $ver" "$dl_s" "$dl_src" \
    "$pkg_s" "$pre_s" "$reconf_s" "$mig_s" "$rst_s" "$health_s" "$bbm_s" "$cnt" "$total" "$pg" "$(ts)" >> "$TIMINGS"
  log "단계 $s 완료: 합계 ${total}s (설치 ${install_s}s, 헬스 ${health_s}s, BBM ${bbm_s}s), PostgreSQL $pg"
  mark_done "03-upgrade-ee-$ver"
done

# ---- 최종 점검 ----
timeout 1800 gitlab-rake gitlab:check SANITIZE=true > "$LOG_DIR/03-gitlab-check.out" 2>&1 || warn "gitlab:check 종료 코드 $?"
log "gitlab:check: 'Try fixing it' $(grep -c 'Try fixing it' "$LOG_DIR/03-gitlab-check.out" || true)건 ($LOG_DIR/03-gitlab-check.out)"
timeout 3600 gitlab-rake gitlab:doctor:secrets > "$LOG_DIR/03-doctor-secrets.out" 2>&1 || die "gitlab:doctor:secrets 실패"
bad=$(grep -E 'failures: [1-9]' "$LOG_DIR/03-doctor-secrets.out" || true)
[ -z "$bad" ] || { echo "$bad"; die "secrets 복호화 실패 항목 있음"; }
log "최종: $(installed_gitlab), PostgreSQL $(psql_q 'SHOW server_version'), 이번 실행 업그레이드 합계 $(( $(date +%s) - UPG_T0 ))s"
{ column -t -s $'\t' "$TIMINGS" 2>/dev/null || cat "$TIMINGS"; } | sed 's/^/    /'
lock_gitlab_pkg   # OS 패치가 gitlab-ee를 올려 필수 stop을 건너뛰지 않게(dnf excludepkgs)
mark_done 03-upgrade
