# Telegram Raffle Bot - Deployment Guide

## Architecture

- **Local machine**: macOS — source code, git repo, editing
- **Remote server**: `unraid-cf` (Unraid) — Docker builds and runs
- **No Docker locally** — all builds happen on the remote server via SSH

## Git Branches

| Branch   | Purpose                  |
|----------|--------------------------|
| `dev`    | Development / testing    |
| `stable` | Production               |

Git remote `origin` points to `https://github.com/liveoak87/Raffle_Bots.git`.

## Server Paths

| Environment | Server Path                            | Container Name    | Image Tag          |
|-------------|----------------------------------------|-------------------|--------------------|
| Dev         | `/mnt/user/appdata/raffle-bot-dev/`    | `raffle-bot-dev`  | `raffle-bot-dev`   |
| Production  | `/mnt/user/appdata/raffle-bot/`        | `raffle-bot`      | `raffle-bot:stable`|

Both have identical structure:
```
├── Dockerfile
├── docker-compose.yml
├── package.json
├── package-lock.json
├── tsconfig.json
├── src/           ← TypeScript source
├── assets/        ← Static assets (GIFs, images)
├── data/          ← Mounted volume for SQLite DB
└── .env           ← BOT_TOKEN, DATABASE_PATH, etc.
```

## Deploy to Dev

The dev bot runs from a versioned Docker image. The old source directory on the server contains independent edits. Leave it intact. The [wheel](LIVE_WHEEL_PLAN.md) has its own Worker, `redbeard-wheel-dev`. No public Docker port or production route is needed.

### 1. Check the dev checkout and publish the Mini App

```bash
test "$(git branch --show-current)" = dev
npm run typecheck && npm test
for file in wheel/public/*.js; do node --check "$file" || exit 1; done
node wheel/build.mjs
cd wheel
npx wrangler whoami
npx wrangler types
npx wrangler deploy --dry-run
npx wrangler deploy
cd ..
```

The bot connects out to the Worker's Durable Object over an authenticated WebSocket. Keep the dev origin and bridge secret in a mode 0600 `.wheel.env` on the bot host. The Worker uses the matching `BRIDGE_SECRET`, set via `npx wrangler secret put BRIDGE_SECRET` from `wheel/` during provisioning or rotation. The Worker never needs a bot token. Never copy a session or secret into a release.

Use `WHEEL_ORIGIN=https://raffle-wheel-dev.dundermifflinserver.com` for dev. The original `workers.dev` hostname remains available for older links but can be inaccessible on some networks. Telegram stores the full Web App URL on each private button. After an origin change, reopen the draft using its bot start link to get a fresh button. A new `/wheel` also uses the current address.

If the Telegram loading screen persists, check [dev health](https://raffle-wheel-dev.dundermifflinserver.com/health) on the same network. The initial page request and the authenticated `/api` call are separate Worker invocations. A successful desktop check alone does not establish that a mobile device can reach the page.

Dev uses `WHEEL_MAIN_APP=1` for [direct group launches](https://core.telegram.org/bots/webapps#launching-the-main-mini-app). The Main Mini App URL in BotFather must match `WHEEL_ORIGIN`, and `getMe.has_main_web_app` should be true. A bot without a configured Main Mini App can use `WHEEL_MAIN_APP=0` for private bot buttons.

### 2. Stage a release from the checked dev commit

```bash
set -eo pipefail
tag=$(git rev-parse --short=12 HEAD)
git archive HEAD Dockerfile .dockerignore package.json package-lock.json tsconfig.json src assets scripts/load-simulate.js wheel/public wheel/build.mjs wheel/relay.js wheel/bridgeAuth.mjs wheel/wrangler.jsonc |
  ssh unraid-cf "set -e; cd /mnt/user/appdata/raffle-bot-dev; mkdir -p releases; mkdir releases/$tag; cd releases/$tag; tar -xf -; docker build -t raffle-wheel-dev:$tag ."
```

### 3. Replace the dev container on Unraid

Run in Bash on the dev host with `tag` set to the staged release. The two application credentials enable live search. The session belongs to the dev bot and is stored separately from the database. The API service supplies only the application ID and hash.

```bash
set -euo pipefail
cd /mnt/user/appdata/raffle-bot-dev
umask 077
test -s .wheel.env
image=raffle-wheel-dev:${tag:?set the release tag}
docker image inspect "$image" >/dev/null
mkdir -p wheel-session wheel-backups
mkdir "wheel-backups/$tag"
docker stop -t 45 raffle-bot-dev
cp -a data/raffle.db* "wheel-backups/$tag/"
docker rename raffle-bot-dev "raffle-bot-dev-before-$tag"
docker update --restart=no "raffle-bot-dev-before-$tag"
docker run -d --name raffle-bot-dev --restart unless-stopped \
  --env-file .env --env-file .wheel.env \
  --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' raffle-telegram-api | grep -E '^TELEGRAM_API_(ID|HASH)=') \
  -e WHEEL_SESSION_FILE=/session/bot -e ADMIN_PORT=8787 \
  -v "$PWD/data:/data" -v "$PWD/wheel-session:/session" \
  --log-opt max-size=10m --log-opt max-file=3 "$image"
```

### 4. Verify

Allow at least one Telegram long poll for health to turn green. Check both the container and relay before tagging the release.

```bash
docker exec raffle-bot-dev wget -qO- http://127.0.0.1:8787/health
docker exec raffle-bot-dev sh -c 'wget -qO- "$WHEEL_ORIGIN/health"'
docker image tag "$image" raffle-bot-dev
```

For rollback, stop the new container, disable its restart policy and rename it. Rename the retained container back to `raffle-bot-dev`, restore `--restart=unless-stopped` and start it. Keep the database backup for recovery. Only one process may poll the dev token at a time.

## Deploy to Production (Stable)

### 1. Build the published stable commit

Run this from the repository after the tested changes reach `stable`. The build context comes from that commit, including the forum-topic and recurring-raffle modules. The image tag records the commit used for the build.

```bash
set -eo pipefail
git fetch origin stable
release_commit=$(git rev-parse origin/stable)
git archive "$release_commit" Dockerfile .dockerignore package.json package-lock.json tsconfig.json src assets scripts/load-simulate.js wheel/public/spin.js |
  ssh unraid-cf "docker build -t raffle-bot:$release_commit -"
```

### 2. Publish the production Mini App

Run from a clean checkout of the same release. The default Worker is dev. Production has a separate hostname, bot username, build directory, signing key and Durable Object.

```bash
cd wheel
npx wrangler deploy --env production --dry-run
npx wrangler deploy --env production
cd ..
```

Production signs each connection on the bot host. Keep the mode 0600 Ed25519 private key in `wheel-session/bridge-private.pem` on that host. At provisioning or rotation, use `openssl pkey -in wheel-session/bridge-private.pem -pubout -outform DER | openssl base64 -A` to obtain the public verification key for `BRIDGE_PUBLIC_KEY` in the production Worker config. Never copy the private key or Telegram credentials to the Worker. Keep the server clock synchronized for the 30-second signature window.

Set `WHEEL_BRIDGE_KEY_FILE=/session/bridge-private.pem` and `WHEEL_ORIGIN=https://raffle-wheel.dundermifflinserver.com` in the host's mode 0600 `.wheel.env`. Enable `WHEEL_MAIN_APP=1` only after confirming that @UltimateRaffleBot uses that URL in BotFather. Use `0` for private chat launches.

### 3. Start the built image

Production uses the private Telegram Bot API container on the `raffle-telegram-api` Docker network. Check that it is running before replacing the bot. A normal raffle bot deploy keeps the same API endpoint and does not require a Telegram session handoff.

```bash
ssh unraid-cf bash -s -- "$release_commit" <<'REMOTE'
set -euo pipefail
umask 077
cd /mnt/user/appdata/raffle-bot
test -s .wheel.env
test -s wheel-session/bridge-private.pem
test "$(docker inspect --format '{{.State.Running}}' raffle-telegram-api)" = true
test "$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' raffle-telegram-api | grep -Ec '^TELEGRAM_API_(ID|HASH)=.+')" = 2
docker network inspect raffle-telegram-api >/dev/null
release_image="raffle-bot:$1"
docker image inspect "$release_image" >/dev/null
mkdir -p wheel-session wheel-backups
mkdir "wheel-backups/$1"
docker stop -t 45 raffle-bot
cp -a data/raffle.db* "wheel-backups/$1/"
docker rename raffle-bot "raffle-bot-before-$1"
docker update --restart=no "raffle-bot-before-$1"
docker run -d --name raffle-bot --restart unless-stopped \
  --network raffle-telegram-api --env-file .env --env-file .wheel.env \
  --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' raffle-telegram-api | grep -E '^TELEGRAM_API_(ID|HASH)=') \
  -e TELEGRAM_API_ROOT=http://raffle-telegram-api:8081 -e ADMIN_PORT=8787 \
  -e WHEEL_SESSION_FILE=/session/bot -v "$PWD/wheel-session:/session" \
  -v /mnt/user/appdata/raffle-bot/data:/data -p 8788:8787 \
  --log-opt max-size=50m --log-opt max-file=1 "$release_image"
REMOTE
```

### 4. Verify and tag the healthy image

Wait for the first successful long poll and the Docker health check.

```bash
set -e
curl -fsS https://raffle-wheel.dundermifflinserver.com/health
curl -fsS https://raffle-admin.dundermifflinserver.com/health
ssh unraid-cf sh -s -- "$release_commit" <<'REMOTE'
set -eu
release_image="raffle-bot:$1"
test "$(docker inspect --format '{{.State.Health.Status}}' raffle-bot)" = healthy
test "$(docker inspect --format '{{.Image}}' raffle-bot)" = "$(docker image inspect --format '{{.Id}}' "$release_image")"
docker tag "$release_image" raffle-bot:stable
REMOTE
```

HTTP 200 confirms that the bot has successfully polled Telegram. See [Bot API handoffs](RECOVERY.md#bot-api-handoffs) before changing the API endpoint or starting the saved rollback container.

## Quick Status Check
```bash
ssh unraid-cf "docker ps --filter name=raffle -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'"
curl -fsS https://raffle-admin.dundermifflinserver.com/health
```

## Rollback Production

Stop the new container, disable its restart policy and rename it. Rename the retained `raffle-bot-before-$release_commit` back to `raffle-bot`, restore `--restart=unless-stopped` and start it on the existing API network. Never run both pollers at once. Verify health before retagging the previous image. Preserve newer data and keep the stopped database snapshot in `wheel-backups/` for recovery. If the Mini App also requires rollback, select the matching production Worker version.

## Environment Variables (.env)

Both environments use `.env` files on the server (not in git):
- `BOT_TOKEN` — Telegram bot token (different per environment)
- `DATABASE_PATH=/data/raffle.db`
- `DATA_RETENTION_HOURS` — Dev: not set (keep all), Prod: `720` (30 days)
- `BOT_OWNER_ID=7936540631`
