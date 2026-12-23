#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
message() {
  local lang=en
  case ${LC_ALL:-${LC_MESSAGES:-${LANG:-en}}} in es*) lang=es ;; esac
  sed -n 's/^  "'"$1"'": "\([^"]*\)",$/\1/p' "blasto_node/locales/$lang.json"
}
usage() {
  cat <<'HELP'
Blasto Core
./install.sh [--local | --local-https | --domain HOST]
             [--host-worker | --docker-worker | --no-worker] [--login]
./install.sh --trust
./install.sh --help

HELP
  message install_help
}
mode=local
domain=${BLASTO_DOMAIN:-localhost}
worker=auto
mount_cli=false
login=false
if [[ $# == 0 && -t 0 ]]; then
  read -rp "$(message install_mode) " answer
  case "$answer" in
    ''|local) set -- --local ;;
    local-https) set -- --local-https ;;
    *) set -- --domain "$answer" ;;
  esac
elif [[ $domain != localhost ]]; then
  mode=public
fi
while (( $# )); do
  case "$1" in
    --local|--local-https) mode=${1#--}; domain=localhost ;;
    --domain) mode=public; domain=${2:?--domain HOST}; shift ;;
    --no-worker) worker=none ;;
    --host-worker) worker=host ;;
    --docker-worker) worker=docker; mount_cli=true ;;
    --login) login=true ;;
    --trust)
      ca=$(mktemp)
      trap 'rm -f "$ca"' EXIT
      docker compose --profile local-https cp caddy:/data/caddy/pki/authorities/local/root.crt "$ca"
      case $(uname) in
        Darwin) sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$ca" ;;
        Linux) sudo install -m644 "$ca" /usr/local/share/ca-certificates/blasto.crt
               sudo update-ca-certificates ;;
        *) exit 1 ;;
      esac
      exit ;;
    --help|-h) usage; exit ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
if [[ $mode == public ]]; then
  domain=$(printf %s "$domain" | tr A-Z a-z)
  [[ $domain =~ ^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$ && $domain != *.localhost ]] || exit 2
fi
touch .env
chmod 600 .env
get_setting() {
  local name value
  case $1 in
    CORE_API_TOKEN) set -- "$1" FOREMAN_API_TOKEN ;;
    CORE_SECRET_KEY) set -- "$1" FOREMAN_SECRET_KEY ;;
    BLASTO_NODE_TOKEN) set -- "$1" FOREMAN_NODE_TOKEN AGENT_FOREMAN_TOKEN ;;
  esac
  for name in "$@"; do
    value=$(sed -n "s/^$name=//p" .env | tail -1)
    value=${!name:-$value}
    if [[ -n $value ]]; then
      printf %s "$value"
      return
    fi
  done
}
put_setting() {
  local temp
  temp=$(mktemp .env.XXXXXX)
  sed "/^$1=/d" .env >"$temp"
  printf '%s=%s\n' "$1" "$2" >>"$temp"
  mv "$temp" .env
  export "$1=$2"
}
for key in CORE_SECRET_KEY BLASTO_NODE_TOKEN POSTGRES_PASSWORD MINIO_ROOT_PASSWORD; do
  value=$(get_setting "$key")
  if [[ -z $value ]]; then
    value=$(openssl rand -hex 32)
    if [[ $key == BLASTO_NODE_TOKEN ]]; then value=local.$value; fi
  fi
  put_setting "$key" "$value"
done
for key in LICENSE_ED25519_PUBLIC_KEY BLASTO_LICENSE_KEY; do
  value=$(get_setting "$key")
  if [[ -z $value && -t 0 ]]; then
    read -rsp "$key " value
    echo
  fi
  put_setting "$key" "$value"
done
if [[ $worker == auto ]]; then
  worker=docker
  if [[ $(get_setting BLASTO_ENABLE_LOCAL_WORKER) == false ]]; then
    worker=none
  elif command -v claude >/dev/null || command -v codex >/dev/null || command -v grok >/dev/null; then
    worker=host
  fi
fi
port=$(get_setting BLASTO_PORT)
port=${port:-8765}
[[ $port =~ ^[0-9]+$ ]] || exit 2
if [[ $mode == public ]]; then
  value=$(get_setting CORE_API_TOKEN)
  put_setting CORE_API_TOKEN "${value:-$(openssl rand -hex 32)}"
fi
put_setting BLASTO_PORT "$port"
put_setting BLASTO_DOMAIN "$domain"
put_setting BLASTO_LOCAL_MODE "$([[ $mode == public ]] && echo false || echo true)"
put_setting BLASTO_ENABLE_LOCAL_WORKER "$([[ $worker == none ]] && echo false || echo true)"
put_setting CADDY_BIND "$([[ $mode == public ]] && echo 0.0.0.0 || echo 127.0.0.1)"
put_setting TLS_POLICY "$([[ $mode == public ]] && echo public || echo local)"
profiles=()
url=http://localhost:$port
if [[ $mode != local ]]; then
  profiles+=("$mode")
  url=https://$domain
fi
if [[ $worker == docker ]]; then profiles+=(worker); fi
put_setting COMPOSE_PROFILES "$(IFS=,; echo "${profiles[*]-}")"
put_setting BLASTO_PUBLIC_URL "$url"
compose=docker-compose.yml
if [[ $worker == docker ]] && $mount_cli; then
  override=.blasto-worker.yml
  printf 'services:\n  worker:\n    volumes:\n' >"$override"
  for dir in .claude .claude.json .codex .config/gh .gemini; do
    if [[ -e $HOME/$dir ]]; then
      printf '      - "${HOME}/%s:/home/blasto/%s:ro"\n' "$dir" "$dir" >>"$override"
      compose=docker-compose.yml:$override
    fi
  done
fi
put_setting COMPOSE_FILE "$compose"
if $login; then docker login; fi
if ! docker compose pull; then
  [[ -t 0 ]] || exit 1
  docker login
  docker compose pull
fi
docker compose --profile worker --profile public stop worker caddy
docker compose up -d
if [[ -f .blasto-worker.pid ]]; then
  pid=$(cat .blasto-worker.pid)
  if [[ $pid =~ ^[0-9]+$ ]] && ps -p "$pid" -o args= | grep -q 'blasto worker .*--node-id local'; then
    kill "$pid"
  fi
  rm -f .blasto-worker.pid
fi
if [[ $worker == host ]]; then
  if ! command -v blasto >/dev/null; then
    python3 -m venv .venv
    .venv/bin/python -m pip install .
    export PATH="$PWD/.venv/bin:$PATH"
  fi
  unset BLASTO_LICENSE_KEY CORE_API_TOKEN CORE_SECRET_KEY FOREMAN_API_TOKEN FOREMAN_SECRET_KEY POSTGRES_PASSWORD MINIO_ROOT_PASSWORD
  checkout=${BLASTO_WORKER_REPO:-$HOME/.blasto/checkout}
  if [[ ! -d $checkout/.git ]]; then
    mkdir -p "$checkout"
    git init -q "$checkout"
    git -C "$checkout" -c user.name=Blasto -c user.email=node@blasto.dev commit --allow-empty -qm init
  fi
  (
    cd "$checkout"
    # A previously installed host CLI may still read only the old name.
    export FOREMAN_NODE_TOKEN="$BLASTO_NODE_TOKEN"
    BLASTO_LOCAL_MODE=true exec nohup blasto worker --control-plane "http://127.0.0.1:$port" --node-id local --execute
  ) </dev/null >>.blasto-worker.log 2>&1 &
  echo "$!" >.blasto-worker.pid
fi
if [[ $mode == local-https ]]; then echo './install.sh --trust'; fi
echo "$url"
if [[ $mode != public ]]; then
  for _ in {1..30}; do
    if curl -fsS "http://127.0.0.1:$port/api/capabilities" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  if command -v xdg-open >/dev/null; then xdg-open "$url" || true
  elif command -v open >/dev/null; then open "$url" || true
  fi
fi
