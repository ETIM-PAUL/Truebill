#!/usr/bin/env bash
# One command to deploy TrueBill to Fly.io. Safe to re-run: it only creates what is missing.
#   scripts/fly-deploy.sh <app-name>      e.g. scripts/fly-deploy.sh truebill-acme
# The app is served at https://<app-name>.fly.dev
set -euo pipefail
cd "$(dirname "$0")/.."

APP="${1:?usage: scripts/fly-deploy.sh <app-name>}"
URL="https://${APP}.fly.dev"

fly auth whoami >/dev/null 2>&1 || { echo "Not logged in to Fly. Run: fly auth login" >&2; exit 1; }

if ! fly apps list 2>/dev/null | awk '{print $1}' | grep -qx "$APP"; then
  echo "Creating app $APP"
  fly apps create "$APP"
fi

REGION="$(sed -n 's/^primary_region *= *"\(.*\)"/\1/p' fly.toml)"
if ! fly volumes list -a "$APP" 2>/dev/null | grep -q truebill_data; then
  echo "Creating the 1 GB volume truebill_data in $REGION"
  fly volumes create truebill_data -a "$APP" -r "$REGION" -s 1 --yes
fi

# The store and agent URLs are compiled into the app, so they have to be the final public addresses.
fly deploy -a "$APP" --ha=false \
  --build-arg "VITE_STORE_URL=${URL}" \
  --build-arg "VITE_PUBLIC_URL=${URL}" \
  --build-arg "VITE_AGENT_URL=https://${APP}-agent.fly.dev"

echo
echo "Deployed: ${URL}"
echo "Check:    curl ${URL}/health"
