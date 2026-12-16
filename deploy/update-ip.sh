#!/usr/bin/env bash
# 공인 IP / 사설 IP 가 바뀌었으면 .env 를 갱신하고 coturn 을 다시 만든다.
# systemd 타이머(videocall-ip.timer)가 5분마다 실행한다. 로그: journalctl -t videocall-ip
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$DIR/.env"
TAG=videocall-ip
log() { logger -t "$TAG" -- "$*"; echo "$*"; }

# 동시에 두 번 실행되지 않도록 잠금
exec 9>/run/videocall-ip.lock
flock -n 9 || exit 0

is_ipv4() {
  [[ $1 =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  for o in "${BASH_REMATCH[@]:1}"; do ((o <= 255)) || return 1; done
}

# ---- 공인 IP: 여러 서비스에 물어서, 응답한 값이 모두 같을 때만 사용 ----
answers=()
for url in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com https://checkip.amazonaws.com; do
  ip=$(curl -4 -fsS --max-time 5 "$url" 2>/dev/null | tr -d '[:space:]') || continue
  is_ipv4 "$ip" && answers+=("$ip")
done
if ((${#answers[@]} < 2)); then
  log "공인 IP 확인 실패 (응답 ${#answers[@]}개) - 건너뜀"
  exit 0
fi
unique=$(printf '%s\n' "${answers[@]}" | sort -u)
if [[ $(wc -l <<<"$unique") -ne 1 ]]; then
  log "공인 IP 응답이 서로 다름 ($(echo $unique)) - 건너뜀"
  exit 0
fi
public_ip=$unique

# ---- 사설 IP: 기본 경로의 출발 주소 ----
private_ip=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
is_ipv4 "$private_ip" || { log "사설 IP 확인 실패 - 건너뜀"; exit 0; }

current_public=$(grep -E '^PUBLIC_IP=' "$ENV_FILE" | cut -d= -f2- || true)
current_private=$(grep -E '^PRIVATE_IP=' "$ENV_FILE" | cut -d= -f2- || true)

if [[ $public_ip == "$current_public" && $private_ip == "$current_private" ]]; then
  # 변경 없음. coturn 이 내려가 있으면 다시 올린다
  if [[ $(docker inspect -f '{{.State.Running}}' coturn 2>/dev/null) != true ]]; then
    log "coturn 이 실행 중이 아님 - 시작"
    (cd "$DIR" && docker compose up -d coturn) >/dev/null
  fi
  exit 0
fi

set_env() {
  if grep -qE "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else echo "$1=$2" >>"$ENV_FILE"; fi
}
[[ $public_ip != "$current_public" ]] && log "공인 IP 변경: ${current_public:-없음} -> $public_ip"
if [[ $private_ip != "$current_private" ]]; then
  log "사설 IP 변경: ${current_private:-없음} -> $private_ip (공유기 포트포워딩 대상도 바꿔야 합니다)"
fi
set_env PUBLIC_IP "$public_ip"
set_env PRIVATE_IP "$private_ip"

(cd "$DIR" && docker compose up -d coturn) >/dev/null
log "coturn 재시작 완료 (external-ip=$public_ip/$private_ip)"
