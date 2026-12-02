#!/usr/bin/env bash
# Deploys the AI payer to Fly.io as <web-app-name>-agent, reading its secrets from agent/.env (never printed).
#   scripts/fly-agent-deploy.sh <web-app-name> [custom-domain]
#   e.g. scripts/fly-agent-deploy.sh truebill truebill.lysthq.com
# With a custom domain, the agent trusts envelope stores and dashboard calls from both that domain and <web-app-name>.fly.dev.
# Run scripts/fly-deploy.sh for the web app first (or after: the web app already points at <web-app-name>-agent).
set -euo pipefail
cd "$(dirname "$0")/.."

WEB="${1:?usage: scripts/fly-agent-deploy.sh <web-app-name> [custom-domain]}"
DOMAIN="${2:-}"
APP="${WEB}-agent"
WEB_URL="https://${WEB}.fly.dev"
ORIGINS="${WEB_URL}${DOMAIN:+,https://${DOMAIN}}"
ENV_FILE="agent/.env"

fly auth whoami >/dev/null 2>&1 || { echo "Not logged in to Fly. Run: fly auth login" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE (the agent's key, phrase and token)." >&2; exit 1; }

# Two agents paying from one key would race each other. Refuse while a local one is running.
if lsof -nP -iTCP:8788 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "A local agent is listening on port 8788. Stop it first (Ctrl+C in its terminal), then re-run." >&2
  exit 1
fi

# A missing optional key is fine: "|| true" stops grep's exit status 1 from ending the script under set -e.
get() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- || true; }
KEY="$(get AGENT_PRIVATE_KEY)"; PHRASE="$(get AGENT_MNEMONIC)"; TOKEN="$(get AGENT_API_TOKEN)"; CLAUDE="$(get ANTHROPIC_API_KEY)"; OPENAI="$(get OPENAI_API_KEY)"; PROVIDER="$(get EXPLAINER_PROVIDER)"; OAIMODEL="$(get OPENAI_MODEL)"
[[ "$KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || { echo "AGENT_PRIVATE_KEY in $ENV_FILE is missing or malformed." >&2; exit 1; }
[ -n "$PHRASE" ] || { echo "AGENT_MNEMONIC in $ENV_FILE is missing." >&2; exit 1; }
[ "${#TOKEN}" -ge 32 ] || { echo "AGENT_API_TOKEN must be 32+ characters when the dashboard is on the internet. Make one: openssl rand -hex 24" >&2; exit 1; }

if ! fly apps list 2>/dev/null | awk '{print $1}' | grep -qx "$APP"; then
  echo "Creating app $APP"
  fly apps create "$APP"
fi
REGION="$(sed -n 's/^primary_region *= *"\(.*\)"/\1/p' fly.agent.toml)"
if ! fly volumes list -a "$APP" 2>/dev/null | grep -q truebill_agent_data; then
  echo "Creating the 1 GB volume truebill_agent_data in $REGION"
  fly volumes create truebill_agent_data -a "$APP" -r "$REGION" -s 1 --yes
fi

echo "Setting secrets (values are not printed)"
{
  printf 'AGENT_PRIVATE_KEY="%s"\n' "$KEY"
  printf 'AGENT_MNEMONIC="%s"\n' "$PHRASE"
  printf 'AGENT_API_TOKEN="%s"\n' "$TOKEN"
  [ -z "$CLAUDE" ] || printf 'ANTHROPIC_API_KEY="%s"\n' "$CLAUDE"
  [ -z "$OPENAI" ] || printf 'OPENAI_API_KEY="%s"\n' "$OPENAI"
  [ -z "$PROVIDER" ] || printf 'EXPLAINER_PROVIDER="%s"\n' "$PROVIDER"
  [ -z "$OAIMODEL" ] || printf 'OPENAI_MODEL="%s"\n' "$OAIMODEL"
} | fly secrets import -a "$APP" --stage >/dev/null

fly deploy -a "$APP" --config fly.agent.toml --ha=false \
  --env "STORE_ORIGINS=${ORIGINS}" \
  --env "AGENT_API_ALLOW_ORIGIN=${ORIGINS}"

echo
echo "Agent: https://${APP}.fly.dev  (health: curl https://${APP}.fly.dev/health)"
SITE="${DOMAIN:+https://${DOMAIN}}"; SITE="${SITE:-$WEB_URL}"
echo "Open ${SITE}/#/agent and paste AGENT_API_TOKEN from $ENV_FILE."
