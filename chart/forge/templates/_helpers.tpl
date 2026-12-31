{{- define "forge.name" -}}
{{- .Values.nameOverride | default .Chart.Name | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
The name of every resource of the release. The release name alone when it already contains the
chart name, so a release called "forge" is not named "forge-forge".
*/}}
{{- define "forge.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := include "forge.name" . }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* The port Forge listens on: its PORT, the container's port and the NetworkPolicy's. */}}
{{- define "forge.containerPort" -}}
3000
{{- end }}

{{/*
"true" when a label selector selects something: matchLabels or matchExpressions not empty. An
empty one, {} or { matchLabels: {} }, would match every pod (or every namespace).
*/}}
{{- define "forge.selectorSet" -}}
{{- $selector := . | default dict }}
{{- if or (get $selector "matchLabels") (get $selector "matchExpressions") }}true{{- end }}
{{- end }}

{{/* Where the pipeline file is mounted, and what PIPELINE_CONFIG_PATH is set to. */}}
{{- define "forge.pipelinePath" -}}
/etc/forge/pipeline.yaml
{{- end }}

{{/* The ConfigMap with pipeline.yaml: the operator's own, or the one this chart renders. */}}
{{- define "forge.pipelineConfigMap" -}}
{{- .Values.pipeline.existingConfigMap | default (printf "%s-pipeline" (include "forge.fullname" .) | trunc 63 | trimSuffix "-") }}
{{- end }}

{{- define "forge.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end }}

{{- define "forge.labels" -}}
{{ include "forge.selectorLabels" . }}
{{ include "forge.chartLabels" . }}
{{- end }}

{{/* The labels the Deployment and the Service select pods by. They must not change between upgrades. */}}
{{- define "forge.selectorLabels" -}}
app.kubernetes.io/name: {{ include "forge.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
The labels of the migration Job and its pod. The name differs from the API's on purpose: with
the same one, the Service would send requests to the migration pod while it runs.
*/}}
{{- define "forge.migrateLabels" -}}
app.kubernetes.io/name: {{ printf "%s-migrate" (include "forge.name" .) | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{ include "forge.chartLabels" . }}
{{- end }}

{{- define "forge.chartLabels" -}}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "forge.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- .Values.serviceAccount.name | default (include "forge.fullname" .) }}
{{- else }}
{{- required "serviceAccount.name is required when serviceAccount.create is false" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
The GitHub organizations Forge has a GitHub App for, as a JSON list: the chart's own value, or the
umbrella chart's global one. Empty means the one organization of the github.appSecret Secret.
A login is in lower case here, as it names the organization's Secret and its folder in the pod.
*/}}
{{- define "forge.githubOrganizations" -}}
{{- $organizations := .Values.github.organizations | default (dig "github" "organizations" list (.Values.global | default dict)) | default list }}
{{- if not (kindIs "slice" $organizations) }}
{{- fail "github.organizations must be a list of GitHub organization logins" }}
{{- end }}
{{- range $organizations }}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$" (toString .)) }}
{{- fail (printf "github.organizations: '%v' is not a GitHub login in lower case (letters, digits and dashes, at most 39 characters)" .) }}
{{- end }}
{{- end }}
{{- if ne (len $organizations) (len (uniq $organizations)) }}
{{- fail "github.organizations lists an organization twice" }}
{{- end }}
{{- toJson $organizations }}
{{- end }}

{{/*
The organization of a ticket that names none: github.defaultOrganization, or the only one listed.
With several it has no default: Forge also writes it on every ticket saved before it had
organizations, which only SQL can undo, so the order of a list must never decide it.
*/}}
{{- define "forge.githubDefaultOrganization" -}}
{{- $organizations := include "forge.githubOrganizations" . | fromJsonArray }}
{{- if and (gt (len $organizations) 1) (not .Values.github.defaultOrganization) }}
{{- fail (printf "github.defaultOrganization is required with several github.organizations: the one of a ticket that names none. On an upgrade, name the one your tickets already belong to: Forge writes it on every ticket that has none. One of: %s" (join ", " $organizations)) }}
{{- end }}
{{- $default := .Values.github.defaultOrganization | default (first $organizations) }}
{{- if not (has $default $organizations) }}
{{- fail (printf "github.defaultOrganization '%s' is not one of github.organizations" $default) }}
{{- end }}
{{- $default }}
{{- end }}

{{/* Where the pod finds each organization's GitHub App: one folder per organization. */}}
{{- define "forge.githubAppsDir" -}}
/etc/forge/github
{{- end }}

{{/* The Secret of one organization's GitHub App: github.appSecret, a dash and the organization. */}}
{{- define "forge.githubAppSecret" -}}
{{- printf "%s-%s" .root.Values.github.appSecret .organization }}
{{- end }}

{{/*
The Kafka brokers as the comma-separated list Forge reads: the chart's own value, or the
umbrella chart's global one. Each may be a list or an already comma-separated string.
Empty with runQueue poll and no brokers, as Forge then uses no Kafka.
*/}}
{{- define "forge.kafkaBrokers" -}}
{{- $brokers := .Values.kafka.brokers | default (dig "kafka" "brokers" "" (.Values.global | default dict)) }}
{{- if and (not $brokers) (ne .Values.runQueue "poll") }}
{{- fail "kafka.brokers is required: the addresses (host:port) of your Kafka brokers. Kafka is a prerequisite; this chart does not install it" }}
{{- end }}
{{- if or (not $brokers) (kindIs "string" $brokers) }}
{{- $brokers }}
{{- else }}
{{- join "," $brokers }}
{{- end }}
{{- end }}

{{/*
Kubernetes must not kill the pod before Forge's own shutdown is over: the delay, then the wait
for open requests, plus 70 seconds to finish two open posts to Slack one after the other, a
ticket's and the daily report's (up to 28 each), and close its Postgres and Kafka clients.
*/}}
{{- define "forge.terminationGracePeriodSeconds" -}}
{{- $shutdownMs := add (int64 .Values.shutdown.delayMs) (int64 .Values.shutdown.timeoutMs) }}
{{- add (div (add $shutdownMs 999) 1000) 70 }}
{{- end }}

{{/*
The environment of the API container: every setting of src/helpers/env.ts, so the chart's values,
not the code's defaults, are what runs.
*/}}
{{- define "forge.env" -}}
{{- if not (has (int .Values.kafka.acks) (list -1 1)) }}
{{- fail "kafka.acks must be 1 (the leader confirms) or -1 (all in-sync replicas confirm)" }}
{{- end }}
{{- if not (has .Values.runQueue (list "kafka" "poll")) }}
{{- fail "runQueue must be kafka or poll" }}
{{- end }}
{{- if not (has .Values.logLevel (list "trace" "debug" "info" "warn" "error" "fatal" "silent")) }}
{{- fail "logLevel must be one of pino's levels: trace, debug, info, warn, error, fatal or silent" }}
{{- end -}}
- { name: APP_NAME, value: {{ include "forge.name" . | quote }} }
- { name: CLUSTER, value: "production" }
- { name: LOG_LEVEL, value: {{ .Values.logLevel | quote }} }
- { name: PORT, value: {{ include "forge.containerPort" . | quote }} }
- { name: HTTP_TIMEOUT, value: "30000" }
- { name: SERVER_KEEP_ALIVE_TIMEOUT, value: "60000" }
- { name: SERVER_SHUTDOWN_DELAY, value: {{ int64 .Values.shutdown.delayMs | quote }} }
- { name: SERVER_SHUTDOWN_TIMEOUT, value: {{ int64 .Values.shutdown.timeoutMs | quote }} }
- { name: EXIT_ON_PROCESS_ERROR, value: {{ .Values.exitOnProcessError | quote }} }
{{ include "forge.databaseUrlEnv" . }}
- { name: DATABASE_STATEMENT_TIMEOUT, value: {{ int64 .Values.postgres.statementTimeoutMs | quote }} }
- { name: RUN_QUEUE, value: {{ .Values.runQueue | quote }} }
{{- $controllerToken := (.Values.controllerToken | default dict).secret | default dict }}
{{- if eq .Values.runQueue "poll" }}
- name: CONTROLLER_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ required "controllerToken.secret.name is required with runQueue poll: the Secret with the token forge-controller sends" $controllerToken.name }}
      key: {{ required "controllerToken.secret.key is required with runQueue poll" $controllerToken.key }}
{{- else }}
- { name: CONTROLLER_TOKEN, value: "" }
{{- end }}
- { name: KAFKA_HOST, value: {{ include "forge.kafkaBrokers" . | quote }} }
- { name: KAFKA_ACKS, value: {{ int64 .Values.kafka.acks | quote }} }
- { name: KAFKA_STATION_REQUESTED_TOPIC, value: {{ required "kafka.stationRequestedTopic is required" .Values.kafka.stationRequestedTopic | quote }} }
- { name: KAFKAJS_NO_PARTITIONER_WARNING, value: "1" }
- { name: TICKET_KEY_PREFIX, value: {{ required "ticketKeyPrefix is required" .Values.ticketKeyPrefix | quote }} }
- { name: RUN_SWEEP_INTERVAL, value: {{ int64 .Values.runs.sweepIntervalMs | quote }} }
- { name: RUN_REQUESTED_TIMEOUT, value: {{ int64 .Values.runs.requestedTimeoutMs | quote }} }
- { name: RUN_RUNNING_TIMEOUT, value: {{ int64 .Values.runs.runningTimeoutMs | quote }} }
- { name: RUN_MERGE_TIMEOUT, value: {{ int64 .Values.runs.mergeTimeoutMs | quote }} }
- { name: RUN_EVENTS_TTL_DAYS, value: {{ int64 .Values.runs.eventsTtlDays | quote }} }
- { name: CHECKS_MAX_ROUNDS, value: {{ int64 .Values.checks.maxRounds | quote }} }
- { name: CHECKS_TIMEOUT, value: {{ int64 .Values.checks.timeoutMs | quote }} }
- { name: CHECKS_GRACE, value: {{ int64 .Values.checks.graceMs | quote }} }
- { name: CONFLICTS_MAX_ROUNDS, value: {{ int64 .Values.conflicts.maxRounds | quote }} }
- { name: REVIEW_MAX_ROUNDS, value: {{ int64 .Values.review.maxRounds | quote }} }
{{- /* Always set, so every env.ts setting is in the chart; "" when null loads as unset (no limit), and 0 stays a limit. A null budget block sets no limits. */}}
{{- $budget := .Values.budget | default dict }}
- { name: BUDGET_MONTHLY_USD, value: {{ if kindIs "invalid" $budget.monthlyUsd }}""{{ else }}{{ $budget.monthlyUsd | quote }}{{ end }} }
- { name: BUDGET_TICKET_CAP_USD, value: {{ if kindIs "invalid" $budget.ticketCapUsd }}""{{ else }}{{ $budget.ticketCapUsd | quote }}{{ end }} }
- { name: GITHUB_API_URL, value: {{ required "github.apiUrl is required" .Values.github.apiUrl | quote }} }
{{- $appSecret := required "github.appSecret is required: the Secret of the GitHub App" .Values.github.appSecret }}
{{- $organizations := include "forge.githubOrganizations" . | fromJsonArray }}
{{- if $organizations }}
{{- /* Each organization's App is a folder of files (see deployment.yaml), so the one App's settings are not read. */}}
- { name: GITHUB_APPS_DIR, value: {{ include "forge.githubAppsDir" . | quote }} }
- { name: GITHUB_ORG, value: {{ include "forge.githubDefaultOrganization" . | quote }} }
{{- else }}
- { name: GITHUB_APPS_DIR, value: "" }
- name: GITHUB_APP_ID
  valueFrom: { secretKeyRef: { name: {{ $appSecret }}, key: app-id } }
- name: GITHUB_ORG
  valueFrom: { secretKeyRef: { name: {{ $appSecret }}, key: org } }
- name: GITHUB_APP_PRIVATE_KEY
  valueFrom: { secretKeyRef: { name: {{ $appSecret }}, key: private-key.pem } }
{{- /* Optional, so an upgrade without the key still starts; the hook then answers 401. */}}
- name: GITHUB_WEBHOOK_SECRET
  valueFrom: { secretKeyRef: { name: {{ $appSecret }}, key: webhook-secret, optional: true } }
{{- end }}
{{- $aiKey := (.Values.aiCredentials | default dict).keySecret | default dict }}
{{- if $aiKey.name }}
- name: AI_CREDENTIALS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $aiKey.name }}
      key: {{ required "aiCredentials.keySecret.key is required with a name" $aiKey.key }}
{{- else }}
- { name: AI_CREDENTIALS_KEY, value: "" }
{{- end }}
- { name: SLACK_CHANNEL, value: {{ .Values.slack.channel | default "" | quote }} }
{{- if .Values.slack.channel }}
- name: SLACK_BOT_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ required "slack.tokenSecret.name is required with slack.channel: the Secret with the bot token" .Values.slack.tokenSecret.name }}
      key: {{ required "slack.tokenSecret.key is required" .Values.slack.tokenSecret.key }}
{{- else }}
- { name: SLACK_BOT_TOKEN, value: "" }
{{- end }}
- { name: SLACK_API_URL, value: "https://slack.com/api" }
- { name: DAILY_REPORT_ENABLED, value: {{ .Values.dailyReport.enabled | quote }} }
- { name: DAILY_REPORT_DAYS, value: {{ required "dailyReport.days is required: one or more of sun, mon, tue, wed, thu, fri and sat" (join "," .Values.dailyReport.days) | quote }} }
- { name: DAILY_REPORT_TIME, value: {{ required "dailyReport.time is required" .Values.dailyReport.time | quote }} }
- { name: DAILY_REPORT_TIME_ZONE, value: {{ required "dailyReport.timeZone is required" .Values.dailyReport.timeZone | quote }} }
- { name: LLM_BASE_URL, value: {{ required "llm.baseUrl is required" .Values.llm.baseUrl | quote }} }
{{- /* Optional, so an upgrade without the Secret still starts; GET /v1/models then says the key is not set. */}}
- name: LLM_API_KEY
  valueFrom:
    secretKeyRef:
      name: {{ required "llm.keySecret.name is required" .Values.llm.keySecret.name }}
      key: {{ required "llm.keySecret.key is required" .Values.llm.keySecret.key }}
      optional: true
- { name: LLM_TIMEOUT, value: {{ int64 .Values.llm.timeoutMs | quote }} }
- { name: PIPELINE_CONFIG_PATH, value: {{ include "forge.pipelinePath" . | quote }} }
{{- $auth := .Values.auth }}
{{- /* A list, or an already comma-separated string. */}}
{{- if kindIs "map" $auth.adminEmails }}
{{- fail "auth.adminEmails must be a list of emails, or one comma-separated string" }}
{{- end }}
{{- $admins := kindIs "string" $auth.adminEmails | ternary $auth.adminEmails (join "," $auth.adminEmails) }}
{{- /* As env.ts checks them, so Helm stops before it changes anything instead of the pod at startup. */}}
{{- if and $admins (not (regexMatch "^[\\s,]*[^\\s@,]+@[^\\s@,]+(\\s*,[\\s,]*[^\\s@,]+@[^\\s@,]+)*[\\s,]*$" $admins)) }}
{{- fail (printf "auth.adminEmails must be emails, got: %s" $admins) }}
{{- end }}
{{- $publicUrl := required "auth.publicUrl is required: the address people open forge-ui at" $auth.publicUrl | toString }}
{{- if not (regexMatch "^(https://[^/\\s?#]+|http://localhost(:[0-9]+)?)/?$" $publicUrl) }}
{{- fail (printf "auth.publicUrl must be an https:// address without a path, or http://localhost with a port, got: %s" $publicUrl) }}
{{- end }}
- { name: PUBLIC_URL, value: {{ $publicUrl | quote }} }
- { name: OIDC_ISSUER_URL, value: {{ required "auth.issuerUrl is required" $auth.issuerUrl | quote }} }
- { name: OIDC_CLIENT_ID, value: {{ required "auth.clientId is required: the ID of your OpenID Connect client" $auth.clientId | quote }} }
- name: OIDC_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ required "auth.clientSecret.name is required: the Secret with the client's secret" $auth.clientSecret.name }}
      key: {{ required "auth.clientSecret.key is required" $auth.clientSecret.key }}
- { name: ADMIN_EMAILS, value: {{ required "auth.adminEmails is required: without an admin nobody can invite people" $admins | quote }} }
- { name: AUTH_DISABLED, value: "false" }
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/*
The environment of the migration Job: only what src/integrations/postgres/migrate.env.ts reads, so
the Job mounts neither the GitHub App's key nor anything else of the API's.
*/}}
{{- define "forge.migrateEnv" -}}
{{ include "forge.databaseUrlEnv" . }}
- { name: LOG_LEVEL, value: {{ .Values.logLevel | quote }} }
{{- with .Values.migrations.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{- define "forge.databaseUrlEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ required "postgres.urlSecret.name is required: the Secret with the Postgres connection string" .Values.postgres.urlSecret.name }}
      key: {{ required "postgres.urlSecret.key is required" .Values.postgres.urlSecret.key }}
{{- end }}
