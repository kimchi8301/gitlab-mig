#!/usr/bin/env bash
# 로컬 검증 전용: AWS 보안 그룹 아웃바운드 차단(가이드 7.2)을 대상 컨테이너의 nftables로 흉내냄
#   bash isolate-target.sh on   → 사설망(소스 컨테이너·Docker DNS)만 허용, 인터넷 차단
#   bash isolate-target.sh off  → 차단 해제 (컷오버 후 운영 기준 개방에 해당)
set -Eeuo pipefail
export MSYS_NO_PATHCONV=1
T=mig-jenkins-tgt
case "${1:-}" in
  on)
    docker exec "$T" bash -c 'rpm -q nftables >/dev/null || timeout 300 dnf -y -q install nftables
nft delete table inet migiso 2>/dev/null || true
nft -f - <<EOF
table inet migiso {
  chain out {
    type filter hook output priority 0; policy drop;
    oif "lo" accept
    ct state established,related accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8 } accept
  }
}
EOF
nft list table inet migiso >/dev/null && echo "isolation on"';;
  off)
    docker exec "$T" bash -c 'nft delete table inet migiso 2>/dev/null || true; echo "isolation off"';;
  *) echo "usage: $0 on|off" >&2; exit 2;;
esac
