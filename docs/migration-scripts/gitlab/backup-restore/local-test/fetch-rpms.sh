#!/usr/bin/env bash
# packages.gitlab.com(공식)에서 el9 RPM을 cache/에 받고 저장소 메타데이터(primary.xml)의 sha256으로 확인함
# 사용: ./fetch-rpms.sh ce:17.1.2 ee:17.1.2 ee:17.3.7 ...   (이미 있고 sha256이 맞으면 건너뜀)
set -Eeuo pipefail
cd "$(dirname "$0")"
mkdir -p cache/meta
meta() { # $1=ce|ee → cache/meta/<ed>-primary.xml (하루 지나면 새로 받음)
  local ed=$1 base="https://packages.gitlab.com/gitlab/gitlab-$1/el/9/x86_64" f="cache/meta/$1-primary.xml" href
  if [ ! -s "$f" ] || [ -n "$(find "$f" -mmin +1440)" ]; then
    href=$(timeout 60 curl -fsSL "$base/repodata/repomd.xml" | tr -d '\n' | grep -oE '<data type="primary">.*</data>' | grep -oE 'href="[^"]+primary.xml.gz"' | head -1 | cut -d'"' -f2)
    timeout 300 curl -fsSL "$base/$href" | gunzip > "$f.tmp" && mv "$f.tmp" "$f"
  fi
  echo "$f"
}
for spec in "$@"; do
  ed=${spec%%:*}; ver=${spec#*:}
  file="gitlab-$ed-$ver-$ed.0.el9.x86_64.rpm"
  m=$(meta "$ed")
  want=$(awk -v f="Packages/g/$file" 'index($0,"<checksum type=\"sha256\"")>0{c=$0} index($0,"href=\"" f "\"")>0{print c; exit}' "$m" | sed -E 's/.*>([0-9a-f]{64})<.*/\1/')
  [ -n "$want" ] || { echo "메타데이터에 없음: $file" >&2; exit 1; }
  if [ -f "cache/$file" ] && [ "$(sha256sum "cache/$file" | cut -d' ' -f1)" = "$want" ]; then echo "OK(cache) $file"; continue; fi
  echo "$(date '+%H:%M:%S') 다운로드 $file"
  timeout 3600 curl -fSL --retry 3 -sS -o "cache/$file.part" "https://packages.gitlab.com/gitlab/gitlab-$ed/el/9/x86_64/Packages/g/$file"
  got=$(sha256sum "cache/$file.part" | cut -d' ' -f1)
  [ "$got" = "$want" ] || { echo "sha256 불일치: $file" >&2; rm -f "cache/$file.part"; exit 1; }
  mv "cache/$file.part" "cache/$file"; echo "$(date '+%H:%M:%S') OK $file"
done
