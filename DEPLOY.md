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

## Container lifecycle

Use the repository deployment commands below for both new bot images and configuration changes. They run [the same rollout script](scripts/rollout-bot.sh) over SSH. The checkout on the server is left alone. Publishing only the web page or Worker does not replace a Docker container.

1. Build an image from the selected Git commit. Lock the target environment and create the replacement before stopping the running bot.
2. Stop the old poller, copy and compare the SQLite files under `wheel-backups/`, then start the replacement with the existing data, session and Telegram API settings.
3. Wait for Docker health, successful Telegram polling and the wheel relay. Production must also return HTTP 200 from its public admin health endpoint.
4. Verify the new container and image IDs, retain the previous image for rollback and tag the live image. Automatically remove only the stopped container replaced by this deployment, by its original ID. Leave other containers, Docker volumes, session files and backups alone.

If a replacement fails, the script restores the previous container and keeps the failed candidate for diagnosis. A cleanup error after promotion leaves the healthy bot running and returns an error. Check the reported container before retrying removal. Never use a global Docker prune for this.

For a read-only check of the current services, run either command from the local checkout.

```bash
npm run deploy:dev -- --check
npm run deploy:production -- --check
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

### 2. Deploy the committed dev bot

```bash
npm run deploy:dev
```

This builds the current `dev` commit on Unraid and runs the health checks and cleanup above. Live member search uses the Telegram application ID and hash from the API service. Keep each bot's own session in its separate `wheel-session/` directory.

## Deploy to Production (Stable)

### 1. Publish the production Mini App

For Worker changes, run from a clean checkout of the published stable release. The default Worker is dev. Production has a separate hostname, bot username, build directory, signing key and Durable Object.

```bash
cd wheel
npx wrangler deploy --env production --dry-run
npx wrangler deploy --env production
cd ..
```

Production signs each connection on the bot host. Keep the mode 0600 Ed25519 private key in `wheel-session/bridge-private.pem` on that host. At provisioning or rotation, use `openssl pkey -in wheel-session/bridge-private.pem -pubout -outform DER | openssl base64 -A` to obtain the public verification key for `BRIDGE_PUBLIC_KEY` in the production Worker config. Never copy the private key or Telegram credentials to the Worker. Keep the server clock synchronized for the 30-second signature window.

Set `WHEEL_BRIDGE_KEY_FILE=/session/bridge-private.pem` and `WHEEL_ORIGIN=https://raffle-wheel.dundermifflinserver.com` in the host's mode 0600 `.wheel.env`. Enable `WHEEL_MAIN_APP=1` only after confirming that @UltimateRaffleBot uses that URL in BotFather. Use `0` for private chat launches.

### 2. Deploy the published stable bot

```bash
npm run deploy:production
```

This fetches `origin/stable`, builds that exact commit on Unraid, then runs the same rollout and cleanup. Production keeps the private Telegram Bot API endpoint on the `raffle-telegram-api` Docker network and port 8788 for the admin service. See [Bot API handoffs](RECOVERY.md#bot-api-handoffs) before changing the API endpoint.

## Quick Status Check
```bash
ssh unraid-cf "docker ps --filter name=raffle -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'"
curl -fsS https://raffle-admin.dundermifflinserver.com/health
```

## Rollback after a successful deployment

Run the command for the affected environment. The deployment script uses the previous image, current environment files and current database. It verifies and cleans up the replacement in the same way. A configuration-only deployment of the same image leaves the prior image tag in place. Revert configuration changes separately if needed.

```bash
npm run deploy:dev -- --rollback
npm run deploy:production -- --rollback
```

The rollback tags are `raffle-wheel-dev:previous` and `raffle-bot:previous`. Each is established on the first successful change of image through this script. If there is no previous image, rollback stops before touching the live bot. Keep the database snapshots for recovery. If the Mini App also needs rollback, select the matching Worker version.

## Environment Variables (.env)

Both environments use `.env` files on the server (not in git):
- `BOT_TOKEN` — Telegram bot token (different per environment)
- `DATABASE_PATH=/data/raffle.db`
- `DATA_RETENTION_HOURS` — Dev: not set (keep all), Prod: `720` (30 days)
- `BOT_OWNER_ID=7936540631`
