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
}

create_dotenv() {
  # Backup and DELETE existing .env
  if [ -f "$FILE" ]; then
    rm -f "$FILE"
    echo "🗑  Deleted old .env"
  fi

  echo "🚀  Generating $FILE for local development"
  echo

  # Helpful header (first write creates the file)
  {
    echo "# Auto-generated on $(date -u +"%Y-%m-%dT%H:%M:%SZ") by ./loadEnv.sh local"
    echo "# Settings left out take their defaults from src/helpers/env.ts"
  } > "$FILE"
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

# Local only: every other install starts from .env.example
if [ "${1:-local}" != "local" ]; then
  echo "Unknown environment: $1" >&2
  echo "loadEnv.sh writes only the local .env; for any other install, start from .env.example" >&2
  exit 1
fi

FILE=".env"

# A throwaway key, base64 so .env holds it unquoted for both `source` and docker --env-file.
# Made before .env is touched, and without the ERR trap, so a failure leaves no partial .env.
github_app_private_key="$(trap - ERR; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | base64 | tr -d '\n')" || github_app_private_key=""
if [ -z "$github_app_private_key" ]; then
  echo "openssl could not generate the throwaway GitHub App key: is openssl installed?" >&2
  exit 1
fi

create_dotenv

setv HOST_IP="$(get_ip)"
setv PORT=4500
setv APP_URL="http://$HOST_IP:$PORT" # The integration tests call the app here
setv LOG_LEVEL=debug
setv CLUSTER=local # Lets GITHUB_API_URL point at the fake GitHub over plain http
setv DATABASE_URL="postgres://postgres:postgres@localhost:5432/forge" # pnpm devstack
setv KAFKA_HOST="$HOST_IP:9092" # pnpm devstack
setv KAFKAJS_NO_PARTITIONER_WARNING=1
setv SERVER_SHUTDOWN_TIMEOUT=1
setv SERVER_SHUTDOWN_DELAY=1
setv RUN_SWEEP_INTERVAL=500 # Short, so the integration tests see the sweep; only CLUSTER=local may go below 1000
setv CHECKS_GRACE=0 # The fake GitHub has a pull request's checks at once
setv GITHUB_APP_ID=1 # Fake, like the rest of the GitHub settings: only the fake GitHub sees them
setv GITHUB_ORG=Grey-Mother # The organization of every ticket: the integration tests' repositories are its own
setv GITHUB_APP_PRIVATE_KEY="$github_app_private_key"
setv GITHUB_API_URL="http://$HOST_IP:4510" # Fake GitHub, never the real one; the integration tests serve it (tests/utils/github.ts)
setv GITHUB_WEBHOOK_SECRET=local-webhook-secret
setv AUTH_DISABLED=true # No sign-in locally: every request is an admin, named by X-User-Id
setv PIPELINE_CONFIG_PATH=chart/forge/pipeline.yaml # The repo's pipeline file; pnpm devstack mounts it into the app container
setv BUDGET_TICKET_CAP_USD=1000 # The integration tests take a ticket past it to open a budget gate; no other test's runs cost that much

# At their defaults, but pnpm devstack or the integration tests read them from .env
setv APP_NAME=forge
setv KAFKA_STATION_REQUESTED_TOPIC=forge.station.requested
setv TICKET_KEY_PREFIX=GM
setv RUN_REQUESTED_TIMEOUT=900000
setv RUN_RUNNING_TIMEOUT=3600000
setv RUN_MERGE_TIMEOUT=300000
setv RUN_EVENTS_TTL_DAYS=7
setv CHECKS_MAX_ROUNDS=2
setv CHECKS_TIMEOUT=3600000
setv CONFLICTS_MAX_ROUNDS=2
setv REVIEW_MAX_ROUNDS=2

echo
echo "🎉  .env file created successfully for local development!"
