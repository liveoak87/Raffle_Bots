#!/usr/bin/env bash
# Executed over SSH by deploy-bot.sh. Keep all state on the Unraid host.
set -euo pipefail
umask 077
fail() { echo "$*" >&2; exit 1; }

case "${1:-}" in
  dev)
    name=raffle-bot-dev
    repo=raffle-wheel-dev
    live_tag=raffle-bot-dev
    options=(--log-opt max-size=10m --log-opt max-file=3)
    ;;
  production)
    name=raffle-bot
    repo=raffle-bot
    live_tag=raffle-bot:stable
    options=(--network raffle-telegram-api -e TELEGRAM_API_ROOT=http://raffle-telegram-api:8081
      -p 8788:8787 --log-opt max-size=50m --log-opt max-file=1)
    ;;
  *) fail "Unknown bot environment" ;;
esac
release=${2:?Missing release}
cd "/mnt/user/appdata/$name"
exec 9<.
flock -n 9 || fail "Another deployment is in progress for $name"

inspect() { docker container inspect --format "$2" "$1"; }
current_id() { inspect "$name" '{{.Id}}'; }
old_id=$(current_id)
old_image=$(inspect "$old_id" '{{.Image}}')
[[ $(inspect "$old_id" '{{.State.Status}}') == running ]] || fail "$name is not running"
data_mount=$(inspect "$old_id" '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}}:{{.Source}}{{end}}{{end}}')
[[ $data_mount == "bind:$PWD/data" ]] || fail "Unexpected database mount on $name"
[[ -s .env && -s .wheel.env && -s data/raffle.db && -d wheel-session ]] || fail "Missing bot files"
[[ $(inspect raffle-telegram-api '{{.State.Running}}') == true ]] || fail "Telegram API is down"
api_credentials() {
  inspect raffle-telegram-api '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^TELEGRAM_API_(ID|HASH)=.+'
}
[[ $(api_credentials | wc -l) -eq 2 ]] || fail "Missing Telegram application credentials"
if [[ $name == raffle-bot ]]; then
  test -s wheel-session/bridge-private.pem
  docker network inspect raffle-telegram-api >/dev/null
fi

# Docker checks polling every 30 seconds. Check the live endpoints too.
healthy() {
  [[ $(inspect "$1" '{{.State.Health.Status}}') == healthy ]] || return 1
  docker exec "$1" node -e '
    const urls = ["http://127.0.0.1:8787/health", process.env.WHEEL_ORIGIN + "/health"];
    Promise.all(urls.map(async url => {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.status !== 200 || (await r.json()).ok !== true) throw Error();
    })).catch(() => process.exit(1));
  ' || return 1
  if [[ $name == raffle-bot ]]; then
    [[ $(curl -sS --max-time 6 -o /dev/null -w '%{http_code}' https://raffle-admin.dundermifflinserver.com/health) == 200 ]] || return 1
  fi
}
if [[ $release == --check ]]; then
  healthy "$old_id" || fail "$name health check failed"
  echo "$name passed preflight and health checks. No changes made."
  exit 0
elif [[ $release == --rollback ]]; then
  release=previous
else
  [[ $release =~ ^[0-9a-f]{40}$ ]] || fail "Expected a full Git commit"
fi
image="$repo:$release"
expected=$(docker image inspect --format '{{.Id}}' "$image")
mkdir -p wheel-backups
backup=$(mktemp -d "wheel-backups/$release.XXXXXXXX")
suffix=${backup##*.}
previous=$name-before-$suffix
candidate=$name-candidate-$suffix

# Create the replacement before touching the running service. Always operate
# on captured IDs so a concurrent rename cannot target another container.
new_id=$(docker create --name "$candidate" --restart=no \
  --env-file .env --env-file .wheel.env --env-file <(api_credentials) \
  -e WHEEL_SESSION_FILE=/session/bot -e ADMIN_PORT=8787 \
  -v "$PWD/data:/data" -v "$PWD/wheel-session:/session" "${options[@]}" "$image")
[[ $(inspect "$new_id" '{{.Image}}') == "$expected" ]] || fail "Built image changed"
[[ $(current_id) == "$old_id" ]] || fail "Running bot changed"

# Never run two pollers at once. A failed rollout keeps both containers
# for diagnosis and restores the previous service using the existing data.
restore_previous() {
  trap - EXIT
  echo "Deployment failed. Restoring $name." >&2
  docker update --restart=no "$new_id" >/dev/null
  if [[ $(inspect "$new_id" '{{.State.Running}}') == true ]]; then
    docker stop -t 45 "$new_id" >/dev/null
  fi
  docker rename "$new_id" "$name-failed-$suffix"
  if [[ $(inspect "$old_id" '{{.Name}}') == "/$previous" ]]; then
    docker rename "$old_id" "$name"
  fi
  docker update --restart=unless-stopped "$old_id" >/dev/null
  docker start "$old_id" >/dev/null
  exit 1
}
trap restore_previous EXIT
docker stop -t 45 "$old_id" >/dev/null
for file in data/raffle.db data/raffle.db-wal data/raffle.db-shm; do
  if [[ -f $file ]]; then
    cp -a "$file" "$backup/"
    cmp -s "$file" "$backup/${file##*/}"
  fi
done
test -s "$backup/raffle.db"
docker rename "$old_id" "$previous"
docker update --restart=no "$old_id" >/dev/null
docker rename "$new_id" "$name"
docker start "$new_id" >/dev/null

deadline=$((SECONDS + 120))
until healthy "$new_id"; do
  [[ $(inspect "$new_id" '{{.State.Running}}') == true && $SECONDS -lt $deadline ]] || fail "$name did not become healthy"
  sleep 3
done
[[ $(current_id) == "$new_id" ]] || fail "Unexpected live container"
[[ $(inspect "$new_id" '{{.Image}}') == "$expected" ]] || fail "Unexpected live image"
docker update --restart=unless-stopped "$new_id" >/dev/null
if [[ $old_image != "$expected" ]]; then
  docker image tag "$old_image" "$repo:previous"
fi
docker image tag "$expected" "$live_tag"
trap - EXIT

# Cleanup failures must never roll back or stop the healthy replacement.
[[ $(current_id) == "$new_id" && $(inspect "$new_id" '{{.State.Health.Status}}') == healthy ]] ||
  fail "Live container changed. Keeping $previous."
[[ $(inspect "$old_id" '{{.Name}} {{.State.Status}}') == "/$previous exited" ]] ||
  fail "Previous container changed. Skipping cleanup."
docker container rm "$old_id" >/dev/null || fail "$name is healthy but cleanup failed for $previous"
echo "$name deployed. Removed $previous. Database backup: $backup"
