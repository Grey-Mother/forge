#!/bin/bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$BASE_DIR/dependencies/docker-compose.yaml"
ENV_FILE="$BASE_DIR/../.env"
# How many forges --app-image starts, one per integration test worker (vitest.config.ts counts their
# env files). At most 10: their ports count up from 4500, and those of their fake GitHubs from 4510.
FORGES=4
HEALTH_TIMEOUT=60 # Seconds until every forge must answer
RUN_APP=false
DOCKER_IMAGE=""

parse_args() {
  echo "🔍 Parsing arguments: $*"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --app-image)
        shift
        if [[ -z "${1:-}" ]]; then
          echo "⚠️  --app-image provided but no image name supplied. Skipping app deployment."
          RUN_APP=false
          return
        fi

        DOCKER_IMAGE="$1"
        RUN_APP=true
        echo "✔️  App image detected: $DOCKER_IMAGE"
        shift
        ;;

      *)
        echo "ℹ️  Unknown argument ignored: $1"
        shift
        ;;
    esac
  done

  if [ "$RUN_APP" = false ]; then
    echo "ℹ️  No app image provided — infra only mode"
  fi
}

create_kafka_topic() {
  local topic_name="$1"
  local partitions="${2:-1}"

  if [ -z "$topic_name" ]; then
    echo "Usage: create_kafka_topic <topic_name> [partitions]"
    return 1
  fi

  echo
  echo "✅ Setting up Kafka topic '$topic_name' with $partitions partition(s)..."
  echo

  docker exec kafka bash -lc "/opt/kafka/bin/kafka-topics.sh \
    --bootstrap-server kafka:29092 \
    --create \
    --topic '${topic_name}' \
    --partitions ${partitions} \
    --replication-factor 1 \
    --if-not-exists"
}

load_env_file() {
  local env_file="${1:-.env}"  # default to .env if not provided

  if [ -f "$env_file" ]; then
    echo "🔑 Loading environment variables from $env_file"
    set -a                # automatically export all variables
    source "$env_file"    # load the file
    set +a
  else
    echo "⚠️  No $env_file file found"
  fi
}

print_endpoints() {
  echo ""
  echo "🚀 Services are starting... here’s what’s available:"
  echo ""
  echo "+--------------------+--------------------------------------+----------------------------------+"
  echo "| Service            | Endpoint                             | Description                      |"
  echo "+--------------------+--------------------------------------+----------------------------------+"
  echo "| Kafka              | localhost:9092                       | Main Kafka broker endpoint       |"
  if [ "$RUN_APP" = false ]; then
    echo "| Kafka UI           | localhost:8080                       | Web UI for managing Kafka topics |"
  fi
  echo "| Postgres           | localhost:5432                       | Postgres (db: forge)             |"
  echo "+--------------------+--------------------------------------+----------------------------------+"
  echo ""
  echo "💡 Tip: Use 'docker compose logs -f' to watch logs or 'docker compose ps' to check status."
  echo ""
}

spin_devstack() {
  local compose_file="$1"
  local services=(kafka postgres)

  # No test uses Kafka UI
  if [ "$RUN_APP" = false ]; then
    services+=(kafka-ui)
  fi

  echo "🔧 Spinning up devstack..."
  echo

  docker compose -f "$compose_file" up -d --wait "${services[@]}"

  print_endpoints

  echo
  echo "📦 Container statuses:"
  echo

  docker compose -f "$compose_file" ps
}

migrate_db() {
  echo
  echo "🗄️  Applying database migrations..."

  pnpm migrate
}

worker_env_file() {
  echo "$ENV_FILE.worker-$1"
}

remove_worker_env_files() {
  rm -f "$ENV_FILE".worker-*
}

remove_old_forges() {
  local containers
  local name

  containers="$(docker ps -a --format '{{.Names}}')"

  for name in $(grep -E "^${APP_NAME}(-[0-9]+)?$" <<< "$containers" || true); do
    echo "🧹  Removing existing container '$name'..."
    docker rm -f "$name" >/dev/null
  done
}

# What a worker's forge has of its own; its container and its tests read this file on top of .env.
# The first worker keeps the values of .env.
write_worker_env() {
  local id="$1"
  local port=$((PORT + id - 1))
  local github_port=$((${GITHUB_API_URL##*:} + id - 1))
  local name="$APP_NAME"
  local database_url="$DATABASE_URL"
  local topic="$KAFKA_STATION_REQUESTED_TOPIC"

  if [ "$id" -gt 1 ]; then
    name="$APP_NAME-$id"
    database_url="${DATABASE_URL}_$id"
    topic="$KAFKA_STATION_REQUESTED_TOPIC.$id"
  fi

  cat > "$(worker_env_file "$id")" <<EOF
APP_NAME=$name
PORT=$port
APP_URL=http://$HOST_IP:$port
DATABASE_URL=$database_url
KAFKA_STATION_REQUESTED_TOPIC=$topic
GITHUB_API_URL=http://$HOST_IP:$github_port
EOF
}

create_database() {
  local name="$1"
  local found

  found="$(docker exec postgres psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$name'")"

  if [ -z "$found" ]; then
    docker exec postgres psql -U postgres -c "CREATE DATABASE \"$name\""
  fi
}

# A function with a ( ) body runs in a subshell, so one worker's settings never leak into the next

prepare_worker() (
  write_worker_env "$1"
  load_env_file "$(worker_env_file "$1")"
  create_kafka_topic "$KAFKA_STATION_REQUESTED_TOPIC"
  create_database "${DATABASE_URL##*/}"
  migrate_db
)

start_forge() (
  load_env_file "$(worker_env_file "$1")"

  # The image holds no pipeline file: the repo's one is mounted at a fixed path, which overrides
  # .env's PIPELINE_CONFIG_PATH (a path on the host, or missing from an older .env).
  local pipeline_path="/etc/forge/pipeline.yaml"

  # Docker takes a setting from the last env file that has it
  docker run -d \
    --name "$APP_NAME" \
    --env-file "$ENV_FILE" \
    --env-file "$(worker_env_file "$1")" \
    --env PIPELINE_CONFIG_PATH="$pipeline_path" \
    --network host \
    --volume "$BASE_DIR/../chart/forge/pipeline.yaml:$pipeline_path:ro" \
    "$DOCKER_IMAGE"

  echo "🐳  Started '$APP_NAME' on $APP_URL"
)

fail_forge() {
  echo "❌ Forge '$APP_NAME' $1. Its logs:"
  docker logs "$APP_NAME" 2>&1
  exit 1
}

# Forge listens only once it has its pipeline, Postgres and Kafka
wait_for_forge() (
  local deadline="$2"

  load_env_file "$(worker_env_file "$1")"

  until curl -fs --max-time 2 -o /dev/null "$APP_URL/health"; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$APP_NAME")" != true ]; then
      fail_forge "stopped"
    fi

    if [ "$SECONDS" -ge "$deadline" ]; then
      fail_forge "did not answer $APP_URL/health within $HEALTH_TIMEOUT seconds"
    fi

    sleep 1
  done

  echo "💚  '$APP_NAME' is healthy"
)

# Used by the tests:integration job of CI
run_with_forges() {
  local id
  local deadline

  remove_old_forges
  spin_devstack "$COMPOSE_FILE"

  for ((id = 1; id <= FORGES; id++)); do
    prepare_worker "$id"
  done

  echo
  echo "🏃  Starting $FORGES app containers using image '$DOCKER_IMAGE'..."

  for ((id = 1; id <= FORGES; id++)); do
    start_forge "$id"
  done

  deadline=$((SECONDS + HEALTH_TIMEOUT))

  for ((id = 1; id <= FORGES; id++)); do
    wait_for_forge "$id" "$deadline"
  done
}

run_infra_only() {
  spin_devstack "$COMPOSE_FILE"
  create_kafka_topic "$KAFKA_STATION_REQUESTED_TOPIC"
  migrate_db
}

parse_args "$@"
load_env_file "$ENV_FILE"
remove_worker_env_files

if [ "$RUN_APP" = true ]; then
  run_with_forges
else
  run_infra_only
fi
