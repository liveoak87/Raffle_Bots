#!/usr/bin/env bash
# Run from the checkout. Only the bot image and deployment script travel to Unraid.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:-}
mode=${2:-deploy}
if [[ $# -gt 2 || ! $target =~ ^(dev|production)$ || ! $mode =~ ^(deploy|--check|--rollback)$ ]]; then
  echo "Usage: bash scripts/deploy-bot.sh dev|production [--check|--rollback]" >&2
  exit 2
fi

remote=(ssh -o BatchMode=yes unraid-cf)
if [[ $mode == deploy ]]; then
  if [[ $target == production ]]; then
    git fetch origin stable
    commit=$(git rev-parse --verify 'origin/stable^{commit}')
    image=raffle-bot
  else
    [[ $(git branch --show-current) == dev ]] || { echo "Deploy dev from the dev branch" >&2; exit 1; }
    commit=$(git rev-parse --verify 'HEAD^{commit}')
    image=raffle-wheel-dev
  fi
  git archive "$commit" Dockerfile .dockerignore package.json package-lock.json tsconfig.json \
    src assets scripts/load-simulate.js wheel/public/spin.js |
    "${remote[@]}" "docker build -t $image:$commit -"
  mode=$commit
fi

"${remote[@]}" bash -s -- "$target" "$mode" < scripts/rollout-bot.sh
