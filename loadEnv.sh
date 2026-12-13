#!/bin/bash

set -eEuo pipefail
trap 'echo "❌ Error on line $LINENO: command exited with status $?" >&2' ERR

setv() {
  local key
  local value
  local kv

  if [ $# -ne 1 ]; then
    echo "setv requires exactly one argument: KEY=VALUE" >&2
    return 1
  fi

  kv="$1"
  if ! printf '%s' "$kv" | grep -q '='; then
    echo "setv requires KEY=VALUE" >&2
    return 1
  fi
  key="${kv%%=*}"
  value="${kv#*=}"

  export "$kv"
  echo "$kv"

  if [ -f "$FILE" ] && grep -qE "^${key}=" "$FILE"; then
    # Escape sed-sensitive chars in value (BSD sed compatible)
    local escaped
    escaped=$(printf '%s' "$value" | sed -e 's/[&/]/\\&/g')
    sed -i '' -e "s|^${key}=.*$|${key}=${escaped}|g" "$FILE"
  else
    printf '%s=%s\n' "$key" "$value" >> "$FILE"
  fi

  # Mirror to YAML file as KEY: "VALUE" - Used by the push pipeline to override env variables
  if [ -n "${YAML_FILE:-}" ]; then
    # Escape for YAML (backslashes, then double quotes), then quote
    local yaml_value line sed_line
    yaml_value=${value//\\/\\\\}
    yaml_value=${yaml_value//\"/\\\"}
    line="${key}: \"${yaml_value}\""

    if [ -f "$YAML_FILE" ] && grep -q "^${key}:" "$YAML_FILE"; then
      # Escape for sed replacement (& and /)
      sed_line=${line//\//\\/}
      sed_line=${sed_line//&/\\&}
      sed -i '' -e "s|^${key}:.*$|${sed_line}|g" "$YAML_FILE"
    else
      printf '%s\n' "$line" >> "$YAML_FILE"
    fi
  fi
}

get_app_url() {
  # if CI is true, we are in a CI/CD pipeline -We need to use the branch name to get the app url.
  if [ "${CI:-}" = "true" ]; then
    # BRANCH_NAME, CI_APP_NAME and CI_BRANCH_SLUG are expected from your CI
    # In-cluster URLs are http://<release>.<namespace>; adjust the namespaces to your cluster.
    if [ "$ENV" = "local" ]; then
      APP_URL="http://$HOST_IP:$PORT"
    elif [ "$GITHUB_REF_TYPE" = "tag" ]; then
      APP_URL="http://$APP_NAME.production"
    elif [ "$BRANCH_NAME" = "main" ] || [ "$BRANCH_NAME" = "master" ]; then
      APP_URL="http://$APP_NAME.staging"
    else
      # Branch deployments in staging. CI should export CI_APP_NAME with the real
      # k8s release name (branch slugified, truncated + hashed) - BRANCH_NAME as-is
      # is wrong for slashed/long branches. Unset under set -u = loud failure.
      APP_URL="http://$CI_APP_NAME.staging"
    fi

    echo "$APP_URL"
  else
    # Non-CI environments default to localhost URL
    echo "http://$HOST_IP:$PORT"
  fi
}

create_dotenv() {
  # Backup and DELETE existing .env
  if [ -f "$FILE" ]; then
    rm -f "$FILE"
    echo "🗑  Deleted old .env"
  fi

  # DELETE existing .env.yaml
  if [ -f "$YAML_FILE" ]; then
    rm -f "$YAML_FILE"
    echo "🗑  Deleted old .env.yaml"
  fi

  echo "🚀  Generating $FILE for environment: $ENV"
  echo

  # Helpful header (first write creates the file)
  {
    echo "# Auto-generated on $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
    echo "# Environment:  $ENV"
    echo
    echo "# ===== Common Settings (shared across environments) ====="
  } > "$FILE"

  # Initialize YAML file as empty
  : > "$YAML_FILE"
}

get_ip_with_ifconfig() {
  local machine_ip

  # Try extracting the IP from WiFi (en0 on macOS)
  machine_ip="$(
    (ifconfig en0 2>/dev/null || true) \
      | grep 'inet ' \
      | cut -d' ' -f2
  )"

  if [ -z "$machine_ip" ]; then
    # Handle if working on LAN / other interfaces
    machine_ip="$(
      ifconfig 2>/dev/null \
        | grep -Eo 'inet (addr:)?([0-9]+\.){3}[0-9]+' \
        | grep -Eo '([0-9]+\.){3}[0-9]+' \
        | grep -v '^127\.0\.0\.1$' \
        | head -n 1
    )"
  fi

  echo "$machine_ip"
}

get_ip_with_iproute() {
  local machine_ip=""

  # Try specific interface first (replace w/ your Wi-Fi interface if needed)
  if ip addr show wlp2s0 >/dev/null 2>&1; then
    machine_ip="$(
      ip -4 addr show wlp2s0 \
        | grep -oP '(?<=inet\s)\d+(\.\d+){3}'
    )"
  fi

  # Fallback: find the first non-loopback IPv4 on any interface
  if [ -z "$machine_ip" ]; then
    machine_ip="$(
      ip -4 addr show \
        | grep -oP '(?<=inet\s)\d+(\.\d+){3}' \
        | grep -v '^127\.' \
        | head -n 1
    )"
  fi

  echo "$machine_ip"
}

get_ip() {
  if command -v ip >/dev/null 2>&1; then
    get_ip_with_iproute
  else
    get_ip_with_ifconfig
  fi
}

get_env() {
  # Capture arg with a default to avoid unbound-variable under `set -u`
  arg=${1-}

  if [ -z "$arg" ]; then
    printf "⚠️  No environment provided; defaulting to 'local'\n" >&2
    printf "%s" "local"
  else
    # Normalize arg (strip CR, lowercase)
    printf "%s" "$arg" | tr -d '\r' | tr '[:upper:]' '[:lower:]'
  fi
}

ENV="$(get_env "${1-}")"
FILE=".env"
YAML_FILE=".env.yaml"

create_dotenv

# Common block (edit once, shared by all envs)
setv APP_NAME=forge
setv HTTP_TIMEOUT=30000
setv DATABASE_STATEMENT_TIMEOUT=10000 # ms; Postgres cancels a statement that runs longer
setv SERVER_KEEP_ALIVE_TIMEOUT=60000
setv HOST_IP="$(get_ip)"
setv KAFKAJS_NO_PARTITIONER_WARNING=1
setv EXIT_ON_PROCESS_ERROR=false # true exits on an unhandledRejection or uncaughtException; see src/app.ts
setv KAFKA_ACKS=1 # Control the number of required acks. -1 = all insync replicas must acknowledge (default), 1 = only waits for the leader to acknowledge. 0 (no acknowledgments) is rejected by src/helpers/env.ts

# Env-specific blocks (only what differs)
case "$ENV" in
  local)
    {
      echo
      echo "# ===== Local Overrides ====="
    } >> "$FILE"
    setv CLUSTER=local
    setv PORT=4500
    setv KAFKA_HOST="$HOST_IP:9092" # Used only for local runs, since KAFKA_HOST is provided by your deployment
    setv DATABASE_URL="postgres://postgres:postgres@localhost:5432/forge" # pnpm devstack; staging/production get it from your deployment
    setv SERVER_SHUTDOWN_TIMEOUT=1
    setv SERVER_SHUTDOWN_DELAY=1
    setv LOG_LEVEL=debug
    setv RUN_SWEEP_INTERVAL=1000 # How often the timeout sweep looks for stuck runs (ms); short, so the integration tests see it
    setv GITHUB_APP_ID=1 # Fake: staging/production get the GitHub App from the github-app Secret
    setv GITHUB_ORG=forge-local
    setv GITHUB_APP_PRIVATE_KEY="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | base64 | tr -d '\n')" # A throwaway key, base64 so .env holds it unquoted for both `source` and docker --env-file; only the fake GitHub sees what it signs
    setv GITHUB_API_URL="http://$HOST_IP:4510" # Fake GitHub, never the real one; the integration tests serve it (tests/utils/github.ts)
    setv GITHUB_WEBHOOK_SECRET=local-webhook-secret
    ;;

  staging)
    {
      echo
      echo "# ===== Staging Overrides ====="
    } >> "$FILE"
    setv CLUSTER=staging
    setv PORT=3000
    setv SERVER_SHUTDOWN_TIMEOUT=30000
    setv SERVER_SHUTDOWN_DELAY=5000
    setv LOG_LEVEL=info
    setv RUN_SWEEP_INTERVAL=60000 # How often the timeout sweep looks for stuck runs (ms)
    ;;

  production)
    {
      echo
      echo "# ===== Production Overrides ====="
    } >> "$FILE"
    setv CLUSTER=production
    setv PORT=3000
    setv SERVER_SHUTDOWN_TIMEOUT=30000
    setv SERVER_SHUTDOWN_DELAY=5000
    setv LOG_LEVEL=info
    setv RUN_SWEEP_INTERVAL=60000 # How often the timeout sweep looks for stuck runs (ms)
    ;;

  *)
    echo "Unknown environment: $ENV"
    echo "Valid options: local, staging, production"
    exit 1
    ;;
esac

setv APP_URL="$(get_app_url)"
setv KAFKA_STATION_REQUESTED_TOPIC="forge.station.requested" # # Cluster prefix is no longer needed - Kafka clusters are already partitioned per environment (stg/prd)
setv TICKET_KEY_PREFIX=GM # Ticket keys are <prefix>-<number>, e.g. GM-123
setv RUN_REQUESTED_TIMEOUT=900000 # A run still requested 15 minutes after it was created is failed (ms)
setv RUN_RUNNING_TIMEOUT=3600000 # A run still running after 60 minutes is failed (ms): the agent Job's 55-minute deadline plus 5 minutes' grace
setv RUN_MERGE_TIMEOUT=300000 # A ticket still waiting for its merge 5 minutes after it last moved is merged again by the sweep (ms)

echo
echo "🎉  .env file created successfully for $ENV environment!"
