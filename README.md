<p align="center">
  <img src="scripts/dependencies/forge.png" alt="Forge logo" width="480"/>
</p>

# Forge

This is the forge API, the API of Forge, the software factory. It owns tickets and the stations they
pass through, and is the only service that writes them to Postgres.

It is a Koa.js service with typed, validated configuration, Pino logging, request validation from an
OpenAPI schema, Prometheus metrics, graceful shutdown, and environment management through
`loadEnv.sh`.

> **Status:** a submitted ticket starts its pipeline: plan, build and review runs by agent pods,
> which report back through the run endpoints. People decide its gates; forge merges its pull
> requests, and sees the ones merged by hand. A ticket can be listed, read back by ID
> and deleted.
> Artifacts can be created with their content, listed, read back by ID, edited and deleted, and
> attached to tickets.

## Endpoints

- `GET /health`: Health check (pings Postgres, see below)
- `POST /v1/tickets/`: Submit a ticket; answers `201` with the saved ticket, or `409` when it would start while a ticket it waits for is not done
- `GET /v1/tickets/`: List tickets, filtered, sorted and paged; `200` with `{ metadata, data }`
- `GET /v1/tickets/:id`: Retrieve a ticket by ID with its runs, gates and artifacts; `404` when it does not exist
- `PATCH /v1/tickets/:id`: Edit a ticket's fields and `rank`, start a backlog ticket or try a stopped one again (`status: in_progress`), or cancel one (`status: cancelled`); `200` with the ticket, `400` for a read-only field or a lower risk without a reason, `409` when its state cannot take the change or it is started while a ticket it waits for is not done
- `DELETE /v1/tickets/:id`: Delete a ticket with its gates and its links to artifacts and other tickets, keeping its runs' cost records; `204`, or `404` when it does not exist
- `POST /v1/tickets/:id/artifacts`: Attach an artifact to a ticket; `201` with the artifact without its content, `200` when the ticket already has it, `409` when the ticket has 50 artifacts
- `DELETE /v1/tickets/:id/artifacts/:artifact_id`: Remove an artifact from a ticket; `204`, or `404` when the ticket or the link does not exist
- `GET /v1/tickets/:id/plan-comments`: List the comments on the ticket's plans, the oldest first, or only the unsent or sent ones with `?sent=false` or `?sent=true`; `200` with `{ metadata, data }`, not paged; see [Plan comments](#plan-comments)
- `POST /v1/tickets/:id/plan-comments`: Comment on lines of the latest plan; `201` with the comment, `400` for lines the plan does not have, `409` for another version of the plan, a ticket that does not wait at `plan_approval` or one with 100 unsent comments
- `PATCH /v1/tickets/:id/plan-comments/:comment_id`: Change the text of your own unsent comment; `200` with the comment, `403` for someone else's, `409` for a sent one
- `DELETE /v1/tickets/:id/plan-comments/:comment_id`: Delete your own unsent comment; `204`, with the same refusals
- `GET /v1/tickets/:id/runs/:run_id/instructions`: A run's instructions: `model` and `effort`, when they are set; `context`, what the run reads besides its task (the ticket with its pull requests and its artifacts without their content); `task`, what to do in this run, from the pipeline's task wording and the ticket; `system_prompt`, who the agent is, from the ticket's pipeline; and `subagents`, the model and effort of each check and advisor (agent pod)
- `GET /v1/tickets/:id/runs`: List a ticket's runs, the oldest first, or one station's with `?station=build`; `200` with `{ data }`, not paged
- `GET /v1/tickets/:id/runs/:run_id`: Retrieve one of the ticket's runs, open or ended, with its result, summary, usage, cost and times; `404` when the ticket does not exist or the run is not its
- `GET /v1/tickets/:id/runs/:run_id/ai-credentials/:provider`: The token of the creator's AI plan, for the agent pod that sends its run's `X-Run-Code`; see [AI plans](#ai-plans)
- `GET /v1/tickets/:id/runs/:run_id/mcp-servers`: The MCP servers of the run with their tokens, for the agent pod that sends its run's `X-Mcp-Code`; `200` with `{ servers, unavailable }`; see [MCP servers of the agents](#mcp-servers-of-the-agents)
- `POST /v1/tickets/:id/runs/:run_id/events`: What the agent of a run did since its last batch (agent pod); `204`, or `409` when the run ended more than 5 minutes ago
- `GET /v1/tickets/:id/runs/:run_id/events`: What the agent of a run did, in order, or only what is newer than `?after=<seq>`; `200` with `{ data, has_events, kept_days }`, not paged
- `PATCH /v1/tickets/:id/runs/:run_id`: A run's report: started, or ended with its output and the ids of the artifacts it made (agent pod); `200` with the run
- `GET /v1/pipeline`: The pipeline forge loaded at startup, resolved: the four stations in order with their agents, each with the model and effort its next run gets, and the gates
- `PUT /v1/pipeline/agents/:name/settings`: Save or clear the `model` and `effort` of a worker, check or advisor (admin); `200` with what is now saved, `400` for a model that is not available or an effort it does not support, `404` for an unknown agent, `503` when forge never got a list of models; see [Models and effort](#models-and-effort)
- `GET /v1/models`: The Claude models of the LLM gateway with the effort levels of each; `200` with `{ metadata, data }`, also when the gateway does not answer. Without a gateway, the list built into forge
- `GET /v1/organizations`: The GitHub organizations forge has a GitHub App for, ordered by login, with the default one marked; see [GitHub organizations](#github-organizations)
- `GET /v1/mcp-servers`: The MCP servers of the agents by name, never with their tokens (admin); `200` with `{ metadata, data }`, not paged. This route and the next three answer `409` without `AI_CREDENTIALS_KEY`; see [MCP servers of the agents](#mcp-servers-of-the-agents)
- `POST /v1/mcp-servers`: Add one with its token (admin); `201`, or `409` when the name is taken
- `PATCH /v1/mcp-servers/:id`: Change one (admin); without a `token` it keeps the saved one; `200`, or `409` when the name is taken
- `DELETE /v1/mcp-servers/:id`: Remove one with its token (admin); `204`, or `404` when it does not exist
- `GET /v1/budget`: The UTC month's spend against the budget limits that are set, and whether more runs are `allowed` (runner controller); see [Budget](#budget)
- `GET /v1/controller/runs`: Only with `RUN_QUEUE=poll`: the runs that wait for their agent, and which of `?running=<run_id>,<run_id>` ended (runner controller, with `Authorization: Bearer <CONTROLLER_TOKEN>`); `200` with `{ requested, ended }`, not paged, `401` without the right token; see [The runs of a polling controller](#the-runs-of-a-polling-controller)
- `GET /v1/gates/:id`: Retrieve a gate by ID; `404` when it does not exist
- `PATCH /v1/gates/:id`: Decide an open gate (`approved`, `rejected`, `changes_requested`, with an optional `comment`, `pull_requests` to approve only some at `code_review`, and `split` to say how to build a plan with tasks) and move its ticket on; `409` when it was already decided, `400` for `changes_requested` on a `budget` gate, or without a comment on a `ui_check` gate, or a choice of pull requests that cannot be made, or a `split` that is missing or sent [where it does not belong](#epics). `changes_requested` at `plan_approval` also sends the unsent [plan comments](#plan-comments)
- `GET /v1/stats`: The last 14 UTC days: what each day's runs cost, and how long shipped tickets took at each station, agents and people apart
- `POST /v1/hooks/github`: The webhook of every GitHub App forge has, signed; a merged pull request finishes its ticket (see [Merging](#merging-and-the-github-hook))
- `POST /v1/artifacts/`: Create an artifact with its content; `201` with the saved artifact
- `GET /v1/artifacts/`: List artifacts, filtered, sorted and paged, with the `tickets` that have them and without their content; `200` with `{ metadata, data }`
- `GET /v1/artifacts/:id`: Retrieve an artifact by ID, with its content and the `tickets` that have it (`id`, `key`, `title`, `station` and `status`); `404` when it does not exist
- `PATCH /v1/artifacts/:id`: Change an artifact's `name` and `content`; `200` with the artifact, `404` when it does not exist
- `DELETE /v1/artifacts/:id`: Delete an artifact; `204`, `404` when it does not exist, or `409` while a ticket has it
- `GET /v1/auth/login`: Start a sign-in: redirects to the provider
- `GET /v1/auth/callback`: Where the provider sends the person back; sets the session cookie and redirects to `PUBLIC_URL`
- `DELETE /v1/auth/session`: Sign out; `204`
- `GET /v1/users/me`: The signed-in person, their role and what it lets them do; `401` when nobody is signed in
- `PATCH /v1/users/me`: Change your own nickname, whatever your role; an empty one takes it away
- `GET /v1/users/me/tokens`: Your personal tokens, expired ones included, without the token itself, and the apps you connected, which have a `host`
- `POST /v1/users/me/tokens`: Create one with a `name` and an `access` of `read`, `write` (the default) or `approve`; `201`, the only answer that has the token
- `DELETE /v1/users/me/tokens/:id`: Revoke one of yours, or disconnect an app; `204`, or `404` when you have no such token
- `GET /v1/users/me/ai-credentials`: Your AI plans and whether forge can use them, never the token; see [AI plans](#ai-plans)
- `PUT /v1/users/me/ai-credentials/:provider`: Save or replace the token of your plan; `200` with the plan, without the token
- `DELETE /v1/users/me/ai-credentials/:provider`: Remove yours; `204`, or `404` when you have none
- `DELETE /v1/users/:id/ai-credentials/:provider`: Remove someone's (admin); `204`, or `404` when they have none
- `GET /v1/oauth/interactions/:uid`: What an AI client that signs in asks for, for forge-ui's `/connect` page
- `POST /v1/oauth/interactions/:uid`: Allow or refuse it; `200` with the `url` the browser goes to next
- `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`, `GET /oauth/jwks`, `GET /.well-known/oauth-authorization-server` and `GET /.well-known/oauth-protected-resource/mcp`: The sign-in of AI clients, as the MCP standard has it; see [MCP server](#mcp-server)
- `POST /mcp`: The MCP server, for AI clients; see [MCP server](#mcp-server)
- `GET /v1/users/`: List the people who were invited; `200` with `{ metadata, data }`. An admin also sees who has an AI plan, never the token
- `POST /v1/users/`: Invite a person by email with a role (admin); `201`, or `409` when the email was already invited
- `PATCH /v1/users/:id`: Change a person's role, remove or restore them (admin); `409` for yourself and the admins of `ADMIN_EMAILS`
- `GET /metrics`: Prometheus metrics (provided by `prometheus-api-metrics`)

### Health check

`GET /health` runs every dependency check in `src/servers/health/health.service.ts` (currently
Postgres, via `Pg.health()`) and returns `200` when all are healthy, `500` otherwise:

```json
{ "status": "ok", "dependencies": [{ "name": "postgres", "status": "healthy" }] }
{ "status": "degraded", "dependencies": [{ "name": "postgres", "status": "unhealthy" }] }
```

A check that returns `false` or throws counts as `unhealthy`. To add a dependency, append
`{ name, check }` to the service's `checks`.

> **Note:** if your orchestrator uses `/health` for both liveness and readiness, a Postgres outage
> fails liveness and restarts the instances. Use a shallow liveness endpoint if that is not wanted.

## Signing in and roles

People sign in with their work account through an OpenID Connect provider (Google by default), and
only those who were invited get in. Forge keeps the session in Postgres for 24 hours and the browser
holds only its token, in an `HttpOnly` cookie. `src/middlewares/identity.ts` puts the person on the
request; every router mounted after it in `src/app.ts` needs one, else the answer is `401`.

| Role       | Can do                                                                                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`   | Read everything.                                                                                                                                                                                                                               |
| `member`   | Also create, edit, reorder, start and cancel tickets; add and edit artifacts, attach and detach them.                                                                                                                                          |
| `approver` | Also decide gates, set a risk that opens no gate (`R0`; a ticket without a risk counts as `R3`) or its reason, and change the work or the artifacts of a ticket that has one, or such an artifact's content, since it merges without a person. |
| `admin`    | Also delete tickets and artifacts, invite people, change their role, remove and restore them, save the model and effort of each agent, and manage the MCP servers of the agents.                                                               |

A `code_review` gate can also be decided by a review on GitHub, by anyone who can push to the
repository (see [Reviewed on GitHub](#merging-and-the-github-hook)).

`ROLE_PERMISSIONS` in `src/servers/users/users.types.ts` is the one list of what a role can do, and
`allow(permission)` on a route checks it (`403`).

- **First admins:** the emails in `ADMIN_EMAILS` become active admins when they next sign in, and nobody
  can change them on the People page while they are listed. They invite the others. Taking an email off
  the list does not lower the role: change or remove the person on the People page afterwards. If no
  admin is left, add the email of someone whose account did not change: they become one.
- **Names:** the provider's `name` is saved at every sign-in. `nickname` is what a person picks for
  themselves; it is only for display, need not be unique, and is forgotten when they are removed.
  Tickets, gates and artifacts keep the email.
- **Invites:** `POST /v1/users` saves the email with a role. Forge sends no email: tell the person to
  open `PUBLIC_URL`. Their first sign-in ties the invite to their account at the provider, so another
  account that later gets the same email is refused, also for an email in `ADMIN_EMAILS`. The log then
  says `not the account this person first signed in with`, with the person's ID.
- **Removing a person** ends their sessions, tokens and connected apps at once. Restoring them is a fresh invite, tied to the account
  they next sign in with. A role change counts from their next request.
- **An account created again** at the provider is refused until an admin removes and restores the person.
  For someone in `ADMIN_EMAILS`, first take the email off the list and restart forge; another admin
  then removes and restores them, and you can list the email again. With no other admin, add a
  second email to the list first and let that person sign in: they are the other admin.
- **Another provider** (`OIDC_ISSUER_URL`) gives everyone a new account, so every stored one is void and
  everyone who signed in before is refused, admins included. Clear them all once, after forge restarted
  with the new provider:

  ```sql
  UPDATE users SET subject = NULL;
  ```

- **Personal tokens** are for clients that are not the UI and cannot [sign in themselves](#mcp-server), sent as `Authorization: Bearer forge_...`. They
  last 7, 30, 60 or 90 days (`expires_in_days`, 90 when left out), only their hash is stored, and they end when revoked or when their owner is removed. A
  token acts as its owner with today's role, up to its `access`: `read` as a `viewer`, `write` as a
  `member`, `approve` as an `approver`. Only people who can decide gates can create an `approve` token:
  whatever holds it, such as an AI agent with a shell, can approve too, and that can merge code. No token
  acts as an admin, and only a signed-in person can manage tokens.
- **Who did it:** `user_id`, `decided_by` and the like are the email of the signed-in person. Forge
  overwrites the `X-User-Id` a caller sends with it.
- **Changes from other sites:** a signed-in person's change, except signing out, must have
  `PUBLIC_URL` as its `Origin`, else it is `403`.
- **Without a session:** the agent pods' run routes (`GET .../instructions`, `PATCH` and `POST .../events` of a run), and
  `GET /v1/tickets/:id`, `POST /v1/artifacts` and `GET /v1/artifacts/:id` with `X-User-Id: *`, which
  forge-controller and the agents send; an artifact created so has `*` as its `user_id`. Also
  `GET /v1/budget`, which the runner controller reads, and the token of a run's AI plan and its MCP servers, which each also
  take a code of the run (see [AI plans](#ai-plans) and [MCP servers of the agents](#mcp-servers-of-the-agents)). Only the network limits who reaches these, so forge-ui's proxy does not pass them on. Turn the
  [NetworkPolicy](#networkpolicy) on. `GET /v1/controller/runs`, which is there only with `RUN_QUEUE=poll`, takes
  no session either, but the `CONTROLLER_TOKEN` forge-controller shares with forge.
- **Setting up Google:** in the Google Cloud console of your Workspace, set the OAuth consent screen
  to **Internal**, create an OAuth client of type **Web application** and give it the redirect URI
  `<PUBLIC_URL>/api/v1/auth/callback`. Its ID and secret are `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
- **Locally:** `AUTH_DISABLED=true` (what `loadEnv.sh` writes) turns sign-in off: every request acts
  as an admin, named by `X-User-Id` (`anonymous` without it), and the two sign-in routes answer `404`.
  One Claude plan then pays for every ticket (see [AI plans](#ai-plans)). It is refused unless
  `CLUSTER` is `local`.

## AI plans

A person can save the token of their own Claude plan (`claude setup-token` prints it) in forge-ui's
Settings. The runs of the tickets they create then use that plan instead of LiteLLM. Without
`AI_CREDENTIALS_KEY` the feature is off: saving answers `409`, and LiteLLM pays for every run.

- **With sign-in off** (`AUTH_DISABLED=true`) there is one plan. Whoever saves it in Settings, it pays for the
  runs of every ticket, also of one created under another `X-User-Id`. It belongs to a person forge adds, `Local user`,
  whom nobody can sign in as. After sign-in is turned on that plan pays for nothing, and people save their own.
- **The token** is stored encrypted (AES-256-GCM, bound to its person and provider) and is in no
  answer but the agent pod's, and in no log. Removing the person deletes it.
- **Who pays** is chosen when a run is requested and shown as its `paid_by`. It is `plan` when the
  model the station's worker runs on (see [Models and effort](#models-and-effort)) is one a Claude plan covers (`claude-*`), the ticket's creator still
  has access and a token forge can read, and the station's last run did not just fail because the plan
  could not pay. Otherwise it is `gateway` (LiteLLM), with a `fallback_reason` when a plan
  could have paid: `no_token`, `refused` or `limit`. Runs requested while plans are off have neither.
- **The run code.** The `station.requested` message of a `plan` run has a `run_code`, an HMAC of the
  run's ID. The pod sends it as `X-Run-Code` to `GET .../runs/:run_id/ai-credentials/:provider` and
  gets the token, until its run reports `running`. Whoever can read the topic can do the same, so
  limit who reads it, and turn the [NetworkPolicy](#networkpolicy) on.
- **When the plan cannot pay**, the run fails and its report says why in `fallback_reason`: `no_token`,
  `refused` or `limit`. Forge requests the station again on LiteLLM, which does not count as one of its
  `max_attempts`. After `refused` or `limit` the plan shows the `problem` and `last_failed` in Settings
  until a run on it succeeds or a new token is saved. A token saved after the run started is not blamed.
- **Without a gateway** (`LLM_BASE_URL` set but empty) every run is a `plan` run, also one whose model no plan
  covers or whose creator has no token. When the plan cannot pay, forge does not try again by itself, as the next
  run would hit the same problem: a plan run fails the ticket, and at any other station the ticket waits for a
  person. After a new token, or once the limit resets, Retry starts a new run on the plan. A run that fails for
  another reason is retried as always.
- **Cost.** A run on a plan stores its tokens but no cost, so no budget counts it. A run that reports a
  cost although its pod never took the token used LiteLLM: it becomes `gateway`, and its cost counts.
- **Turning it on.** Deploy the forge-controller and agent versions that know `run_code` first, then
  set the key: `openssl rand -hex 32` in a Secret, named in `aiCredentials.keySecret`. It also turns on the
  [MCP servers of the agents](#mcp-servers-of-the-agents). Forge cannot
  read tokens saved under another key: their runs use LiteLLM until each person saves theirs again.

## MCP servers of the agents

An admin can give the agents remote MCP servers, such as the docs or the search of your company: a
name, an `https` address and a token, through `/v1/mcp-servers`. This is not [forge's own MCP server](#mcp-server),
which people's AI clients use.

- **Which runs get one.** A run gets every server that is `enabled`, is for the organization of its ticket
  (`all_organizations`, or listed in `organizations`), and is for its station (`stations`: `plan`, `build`,
  `review`). It gets nothing of any other server, not even its name. With no organization listed, a server
  reaches no run; one that forge has no GitHub App for is taken as it is, so check the spelling against
  `GET /v1/organizations`. A change applies from the next run.
- **The token** goes in `Authorization: Bearer <token>` (`auth_type` `bearer`), or alone in the header named by
  `auth_header` (`header`). It is stored encrypted (AES-256-GCM, bound to its server) and is in no answer but
  the agent pod's, and in no log. An edit without a token keeps the saved one, also when it changes the address,
  which then gets it. Every admin sees the address, so do not put a key in it.
- **The key** is `AI_CREDENTIALS_KEY`, the same as for [AI plans](#ai-plans); setting it turns both on. Without it
  the admin routes answer `409`, runs get no code and work as before, and the saved servers stay. With another
  key forge cannot read the tokens saved before: `token_readable` is then `false`, and runs go on without those
  servers, named in `unavailable`, until an admin saves each token again.
- **The code.** While the key is set, the `station.requested` message of every run has an `mcp_code`, an HMAC of the
  run's ID that forge never stores. The pod sends it as `X-Mcp-Code` to `GET .../runs/:run_id/mcp-servers` and gets
  the servers of that run alone, as often as it asks, until its run reports `running` or its ticket ends. Whoever
  can read the topic can do the same, so limit who reads it, and turn the [NetworkPolicy](#networkpolicy) on.
- **The order of deployment.** Forge can go first: an older forge-controller ignores the code, and an older agent
  never asks. The servers reach the runs once the forge-controller and agent versions that know `mcp_code` run too.
- **Two of one name.** When the agent chart's `mcpServers` has a server of the same name, forge's wins.

Forge never calls these addresses itself, so a wrong address or token shows only in a run.

## MCP server

`/mcp` lets an AI client such as Claude Code or Cursor work with forge: Streamable HTTP, without
sessions. It takes the token of a signed-in client or a personal token, never the UI's session cookie;
with `AUTH_DISABLED=true` it takes requests without one. forge-ui's Settings page shows the setup.

**Signing in.** A client that gets a `401` from `/mcp` reads there where to sign in, and opens forge in
the browser. The person signs in as always and picks what the app may do on forge-ui's `/connect` page.
[`oidc-provider`](https://github.com/panva/node-oidc-provider) speaks the protocol (`src/integrations/oauth`);
its version is pinned, as the part that reads client documents is still experimental.

- **Any app may connect.** It names itself by the https address of a document that its maker publishes.
  Forge reads that document, so it needs egress to it; addresses inside the network are refused. The page
  warns about every maker but those in `Oauth.KNOWN_HOSTS`.
- **What it may do:** as with a personal token, up to the person's role of today. `approve` is offered only
  to people who can decide gates, and never picked for them.
- **How long:** a token works for an hour. The client renews it by itself, for 90 days or until 30 days
  without use; then the person allows it again. A renewal token works once: a second use later than 10
  seconds after the first ends the connection, since someone may have stolen it.
- **Ending it:** revoke it in Settings, or remove the person. Both count from the next request.
- **The public address:** forge-ui's proxy must pass `/oauth/` and the two `/.well-known/` pages to forge.

| Tool                                         | Does                                                                                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `show_board`, `show_ticket`                  | Draw the board, or where a ticket is in its pipeline, as Markdown and as a card                                                                                                                                                 |
| `list_organizations`                         | The GitHub organizations a ticket can belong to, and the default one                                                                                                                                                            |
| `list_tickets`, `get_ticket`, `get_run`      | Read. A ticket is named by its key or its ID.                                                                                                                                                                                   |
| `get_plan`, `get_artifact`, `list_artifacts` | Read a ticket's latest plan, with `lines` numbered and with its comments beside them, and any artifact                                                                                                                          |
| `list_plan_comments`                         | Reads the comments on a ticket's plans, or only the unsent ones                                                                                                                                                                 |
| `add_plan_comment`                           | Comments on lines of the latest plan, as the token's owner. Needs a `write` token                                                                                                                                               |
| `edit_plan_comment`, `delete_plan_comment`   | Change or delete the caller's own unsent comment. Need a `write` token                                                                                                                                                          |
| `create_ticket`                              | Saves to the backlog, with `origin` `mcp`; starts no agent. Takes an `organization` when forge works with several, and `waits_for`                                                                                              |
| `update_ticket`                              | Changes fields, `waits_for` included, never the status                                                                                                                                                                          |
| `start_ticket`                               | Starts a backlog ticket, or tries a stopped one again. Refused while it waits for others, unless sent `start_anyway`                                                                                                            |
| `add_artifact`                               | Creates an artifact and attaches it to a ticket                                                                                                                                                                                 |
| `decide_gate`                                | Approves, rejects or asks for changes (not at a `budget` gate, and with a comment at `ui_check`); `pull_requests` approves only some at `code_review`. Needs an `approve` token, and Claude Code asks the person on every call. |

A tool (`src/servers/mcp/mcp.server.ts`) calls forge's own REST API over loopback with the caller's
token, so validation, roles and logs are the same as for any request, and forge's reason for a refusal
is what the client reads.

A drawing is made once, as data (`mcp.drawing.ts`), and shown twice: as Markdown, which a terminal draws
itself, and as `src/servers/mcp/views/card.html`, which clients with
[MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) show in the chat. The card's buttons
only write a message into the chat, so a gate is still decided by `decide_gate`. Claude Code asks
the person before each `decide_gate` and `start_ticket`; whether another client asks is up to its settings.

The `forge` skill (`src/servers/mcp/skills/forge/SKILL.md`) comes with the server, through MCP's skills
extension: Claude Code reads it from 2.1.331 on. For every other client the `status` prompt carries the
same text, in Claude Code as `/mcp__forge__status [ticket]`.

## Tickets

The contract lives in `src/docs/swagger.yaml` (`Ticket`, `CreateTicket`, `RunSummary`, `Run`) and is
mirrored by the Zod schemas in `src/servers/tickets/tickets.types.ts`.

- **Submit:** the request schema is the intake gate. `title`, a non-empty `description`, `origin` and
  at least one `dod` item are required; a miss is a `400` and nothing is saved. `repositories` is
  optional: see Repositories. A ticket is saved as `ready` at the `intake` station, stamped with the loaded pipeline
  (`pipeline` in the response; see [Pipeline config](#pipeline-config)), and with
  `type` `triage` and no `tags` unless sent. Submitting starts the pipeline (see below), so the `201`
  already shows the ticket `in_progress` at `plan`, whatever its risk, with one `requested` run.
  With `status: ready` it is saved to the backlog instead: `ready` at `intake`, with no run, until
  `PATCH /v1/tickets/:id` with `status: in_progress` starts it on the pipeline loaded then.
- **Repositories:** the ones a build run may open pull requests in. The plan run names them: when it
  succeeds, its `result.repositories` replace the ticket's `repositories`, before the ticket moves.
  A plan that names none leaves them as they are. Every ticket is planned, `R0` too. `R0` has no
  approval gates, so its ticket can go from submit to merge with no person involved. When an `R0`
  ticket was sent with repositories and its plan changes one it was not sent with, forge raises it
  to the lowest level whose gates in the ticket's copy include `code_review` (`R1` in the chart's
  pipeline), so a person approves the code before it merges.
- **Organization:** `organization` is the GitHub organization the ticket belongs to, its login in
  lower case. A submit may name one of `GET /v1/organizations`, in either case; left out, the
  ticket gets the default one (`GITHUB_ORG`). It never changes. Every repository of the ticket is
  that organization's: another owner is a `400` on a submit and on a `PATCH`, and a plan run that
  names one fails as `invalid plan output`, so the retry rules apply. `GET /v1/tickets?organization=`
  filters by it. See [GitHub organizations](#github-organizations).
- **Created by:** `user_id` is the email of the signed-in person who created the ticket, not from
  the body, and never changes. A ticket is not assigned to anyone: agents do the work, and people
  decide its gates (`decided_by`).
- **Headers:** every ticket request needs a non-empty `X-Request-Id`.
- **Artifacts:** `GET /v1/tickets/:id` and the `201` of a submit carry `artifacts`, the artifacts
  attached to the ticket without their content, the oldest attach first (`[]` when there are
  none). The list does not.
- **Waits for:** `waits_for`, on submit and on `PATCH`, names up to 20 tickets that should be done first, by
  key or ID, of any organization. On `PATCH` it replaces the whole list, and only in the backlog. The
  ticket and the list show it, with `waited_for_by` for the other side. Starting the ticket while one of
  them is not `done` is a `409` that lists them in `unfinished`, and saves nothing; `start_anyway: true`
  starts it all the same. Trying a stopped ticket again never warns. Forge itself starts only the tasks of
  an [epic](#epics) once what they wait for is done; it starts no other ticket because of a link.
- **Epics and tasks:** a ticket is an epic when others have it as their parent, and those are its tasks;
  code and API say `parent` and `parts`. A task shows its `parent`, its `part_number`, and `start_by_hand`
  when a person starts it. An epic shows `parts_paused` and `parts_progress`: how many tasks it has, how
  many are done, cancelled, running or need a person, and what they and its own runs cost.
  `GET /v1/tickets/:id` also has its `parts`. A task needs a person when it is `failed` or `waiting`, or
  when it is in the backlog and either a ticket it waits for is `cancelled`, or it is started by hand and
  everything it waits for is `done`. On any other ticket these fields are left out.
  Tasks are made by approving a plan with `split: true`, see [Epics](#epics).
- **Proposed parts:** `proposed_parts` has the parts of the latest succeeded plan, only while the ticket
  waits at its `plan_approval` gate.
- **Pause:** `PATCH /v1/tickets/:id` with `parts_paused` pauses an epic or takes the pause away; a ticket
  without tasks is a `409`. While it is paused forge starts none of its
  tasks; those that run go on, and a person can still start one. Taking the pause away starts what is ready.
- **Read-only:** fields such as `key`, `pipeline`, `station` and `runs` are set by Forge;
  sending one is a `400`. `status` takes only `ready` and `in_progress` on submit, and `in_progress`
  and `cancelled` on `PATCH`.
- **Edit:** `PATCH /v1/tickets/:id` changes the fields sent (`title`, `description`, `dod`,
  `repositories`, `tags`, `priority`, `type`, `risk`, `rank`) under the ticket's lock. A run already
  going is not restarted: its next `GET .../instructions` reads the edit. A done or cancelled ticket takes
  only `rank` (`409` for anything else). A `400` or `409` saves nothing, the other fields included.
- **Cancel:** `PATCH` with `status: cancelled`, on any ticket that is not done or cancelled: the open
  gate closes as `rejected` (decided by the signed-in person), the open run ends `failed` with reason
  `cancelled`, and forge closes the unmerged pull requests after the commit, as a rejected
  `code_review` does: only those still open and opened by the App, not from a fork. A ticket forge
  is merging (`in_progress` at `review` with no open run) is a `409`, and so is a ticket with a
  merged pull request (a failed merge merged the others): a cancel would leave merged code on a
  cancelled ticket. If a build the cancel ended still reports `succeeded`, forge closes the pull
  requests it names, once and best effort: only those in the ticket's repositories, held by no live
  ticket, still open and opened by the App. It logs each it closes at info, and each it leaves open
  at warn.
- **Rank:** the ticket's place in its board column, lowest first, the same for everyone. A new
  ticket gets `-created`, and a ticket that changes station gets `-now`, so both land at the top. The
  board sends the midpoint of the two neighbours a ticket was dropped between; a rank sent with a
  start wins over the top. A double holds about 20 drops into one gap before two midpoints collide;
  renumbering a column is a follow-up. A ticket inserted without a rank (an older pod) gets the top.
- **Key:** a readable key such as `GM-123`: `TICKET_KEY_PREFIX` plus the next number of the
  `tickets_key_seq` Postgres sequence. A failed insert still uses its number, so keys can have gaps.
- **Risk:** `{ level, reason }` in the API, with `level` from `R0` to `R3`; stored as two columns.
  A succeeded plan, build or review run may raise it (`result.risk` in its output), never lower it;
  people raise it, or lower it with a `reason` (`PATCH /v1/tickets/:id`; without one it is a `400`).
  A `reason` a person sends, on create or `PATCH`, is 1 to 500 characters and not only whitespace.
- **Station:** the station the ticket is at now. One of `intake`, `plan`, `build`, `review`, `deploy`.
- **Gate:** the gate the ticket waits at (`id`, `kind`, `created`), left out when it waits at none;
  on the ticket and in the list, so a person can find the gate to decide. The ticket (not the list)
  also has `gates`: every gate it came to, the oldest first, with who decided it, when and the
  comment. It is not capped, on purpose: it is the ticket's decision history, and grows by one gate
  per plan approval, UI check, code review or budget gate the ticket reaches. Deciding one (`PATCH /v1/gates/:id`,
  with the signed-in person saved as `decided_by`) closes it in the same transaction as the ticket's
  move. A `code_review` with changes requested keeps its comment on the gate and requests a build run
  whose `task` carries it. An approved `code_review` has `pull_requests`: which ones the approval was
  for, each a `repository` and a `number`, also when it was for all. It is left out on an approval
  from before forge saved it, which was for all, and on a gate that a merge by hand closed. A `budget` gate opens instead of a run once the ticket's spend reaches its
  cap (see [Budget](#budget)). At most one gate of a kind is open per ticket (a partial unique index).
- **Runs:** one record per run, that is one attempt of a station on the ticket: `id` (the
  `run_id`), `station`, `status` (`requested`, `running`, `succeeded`, `incomplete`, `failed`), `attempt`,
  `cost_usd` once its report sent a `usage.cost`, and `paid_by` and `fallback_reason` (see
  [AI plans](#ai-plans)). A field without a value is left out, never `null`.
- **Cost:** `cost_usd` on the ticket (get and list) is the sum of its runs' `cost_usd` in US dollars,
  `0` when none has one. The list reads it in the page's query, not once per ticket.
- **List:** filters (`status`, `station`, `risk`, `tag`, `user_id`, `project_id`) take one value each
  and combine with AND. `sort` is `-created` (default), `created`, `-modified`, `modified` or `rank`
  (the board's order, lowest first), with ties ordered by `id`. `page` starts at 1 and is at most 10000; `limit` defaults to 25 and is at most 50. Items carry no `runs`, `gates` or `artifacts`, and `metadata.total` counts the matching tickets over all pages.
- **Timestamps:** `created` and `modified` are ISO date-times in the API and epoch ms in Postgres.

### Plan comments

People and AI clients comment on lines of a ticket's plan, and see each other's comments. They are saved
in `plan_comments`; the rules are in `src/servers/tickets/tickets.service.ts`.

- **On which plan:** only the ticket's latest one, and only while the ticket waits at `plan_approval`. A
  comment names the exact version: the artifact's id and its `modified`. An edit of the artifact, even of
  its name, is a new version. `current` says whether a comment is on the latest one; only then do its lines
  mean anything.
- **Lines** are those of the plan's Markdown, from 1; a line break at the very end starts no new line.
  Without a `quote`, forge quotes the lines. It also saves the heading they are under as `section`.
  `anchor` is where forge-ui drew the picked words; forge only keeps it.
- **Who:** adding needs `tickets:write`; anyone signed in may read. Only the author changes or deletes a
  comment, and only while it is unsent; an admin cannot either.
- **Sending:** `changes_requested` at `plan_approval` sends every unsent comment of the ticket, also one on
  an earlier version, in the transaction of the decision: they get `sent` and `gate_id`, and go into the
  next plan task with the decision's own `comment` (see “A run's task” in [Pipeline config](#pipeline-config)). Approving or
  rejecting leaves them unsent.
- **What a comment never does:** decide a gate, start a run or publish an event. Its text is data, which the
  MCP tools say next to it.
- **Limits:** a comment and a quote have up to 10,000 characters each. A ticket
  has at most 100 unsent comments (`Tickets.MAX_UNSENT_COMMENTS`): one more is a `409` until the plan is sent
  back or one is deleted. Sent ones do not count.

## TicketsService

`TicketsService` (`src/servers/tickets/tickets.service.ts`) is the only code that moves a ticket past `ready`. It has
two parts:

- **`transition(state, input)`**: a pure state machine. The state carries what the ticket's own
  pipeline turns on for its risk (the two gates) and its `max_attempts`; a ticket with no
  copy uses the loaded pipeline. It answers the ticket's next state and the actions to take
  (request a run, open a gate, merge), or nothing for an input that does not fit the state (`409`).
- **The runner**: each change runs in one transaction with the ticket row locked
  (`SELECT ... FOR UPDATE`). It writes the ticket, run and gate rows, then publishes
  `station.requested` after the commit. A failed publish leaves the run `requested`; the sweep then
  fails it and the normal retry follows.

The pipeline. A ticket with no risk is treated as `R3` until something sets one.

| When                                              | Then                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Created, or a backlog ticket started              | Request plan                                                                                  |
| A stopped ticket tried again                      | Request a run of its station                                                                  |
| Tried again after a review that did not approve   | Open a `code_review` gate and wait, `R0` too                                                  |
| Plan succeeded                                    | `R2`/`R3`, or it has tasks: open a `plan_approval` gate and wait. Otherwise request build     |
| Plan approved                                     | Request build                                                                                 |
| Plan with tasks approved with `split: true`       | Create the tasks and stay at plan, `in_progress` with no run, as an [epic](#epics)            |
| A task of an epic started, by forge or a person   | Request build, never plan: it has the plan of its epic                                        |
| Every task of an epic done or cancelled           | Post to [Slack](#slack) and done, or cancelled when no task is done                           |
| Build succeeded                                   | Wait for the [checks](#waiting-for-checks) of its pull requests                               |
| Checks passed, or there are none                  | Request review. `R1`+ with new screenshots: open a [`ui_check`](#check-the-ui) gate and wait  |
| Checks failed                                     | Request build to fix them, up to `CHECKS_MAX_ROUNDS` times in a row                           |
| Checks still failed, unfinished, or a PR closed   | Open a `code_review` gate and wait, `R0` too                                                  |
| Review succeeded, every PR approved               | `R1`+: open a `code_review` gate and wait. `R0`: merge, or a gate too when a PR has no checks |
| Review succeeded, changes requested, rounds left  | Request build to [fix it](#review-rounds), up to `REVIEW_MAX_ROUNDS` times, `R0` to `R3`      |
| Review succeeded, changes requested, none left    | Open a `code_review` gate and wait, `R0` too                                                  |
| Review commented on a PR, or left one out         | Open a `code_review` gate and wait, `R0` too, also with rounds left                           |
| A PR conflicts with its base at `code_review`     | Request build to [fix it](#merge-conflicts), up to `CONFLICTS_MAX_ROUNDS` times in a row      |
| A run incomplete, failed, timed out               | Retry once; then wait, except a plan the agent failed twice fails it                          |
| Merged, in progress or waiting at build or review | Post to [Slack](#slack) at station `deploy`, or done there when forge has no channel          |
| Posted to Slack                                   | Done, at station `deploy`                                                                     |
| The post failed                                   | Retry once; then done anyway, with the error on the run                                       |
| Merge failed                                      | Open a `code_review` gate and wait, `R0` too                                                  |
| Merged only the chosen ones                       | Open a `code_review` gate for the rest and wait                                               |
| `ui_check` approved                               | Request review                                                                                |
| `ui_check` changes requested                      | Request build to fix the same pull requests, the comment in its task                          |
| `ui_check` rejected                               | Cancel, and close the run's unmerged pull requests                                            |
| `code_review` changes requested                   | Request build to fix the same pull requests, the comment in its task                          |
| `code_review` rejected                            | Cancel, and close the run's unmerged pull requests                                            |
| Any of the above requests a run, spend at the cap | Open a `budget` gate and wait at the run's station; request no run                            |
| `budget` approved                                 | Request the held run, and raise the ticket's cap                                              |
| `budget` rejected                                 | Cancel, and close the run's unmerged pull requests                                            |
| Cancelled by a person, unless done                | Cancel, reject the open gate, fail the open run, close unmerged PRs                           |

Gate decisions come from `PATCH /v1/gates/:id` or, for `code_review`, from reviews on GitHub. Merges come
from forge itself, or are made by hand on GitHub, where forge's sweep or the hook sees them
(see [Merging](#merging-and-the-github-hook)).

The same pipeline as a flow. Each box is the ticket's station and status. A miss is a run that ended
`incomplete` or `failed`, or timed out. Edges marked GM-025 come from gate decisions, forge's merge
and the GitHub hook.

```mermaid
stateDiagram-v2
    direction LR

    plan: plan · in_progress
    planGate: plan · waiting<br/>plan_approval gate open
    epic: plan · in_progress<br/>no run, its tasks are built
    build: build · in_progress
    checks: build · in_progress<br/>no run, waiting for checks
    uiGate: build · waiting<br/>ui_check gate open
    review: review · in_progress
    reviewGate: review · waiting<br/>code_review gate open
    merging: review · in_progress<br/>merge requested
    person: waiting for a person<br/>no gate, stays at its station

    backlog: intake · ready<br/>saved with status ready

    [*] --> plan: created
    [*] --> backlog: created, status ready
    backlog --> plan: started
    backlog --> build: started, a task of an epic

    plan --> planGate: succeeded, R2 R3 or no risk, or a plan with tasks
    plan --> build: succeeded, R0 R1
    plan --> plan: first miss, retry
    plan --> failed: second miss, agent failed
    plan --> person: second miss, incomplete or timeout

    planGate --> build: approved, as one (GM-025)
    planGate --> epic: approved with split (GM-044)
    epic --> done: every task done or cancelled, one done at least (GM-044)
    epic --> cancelled: every task cancelled (GM-044)
    planGate --> plan: changes requested, comment goes in the task (GM-025)
    planGate --> cancelled: rejected (GM-025)

    build --> checks: succeeded
    checks --> review: passed, or none
    checks --> uiGate: passed, or none, R1 to R3 with new screenshots
    checks --> build: failed, fix the PRs
    checks --> reviewGate: failed again, or not finished in time
    checks --> done: merged on GitHub
    build --> build: first miss, retry
    build --> person: second miss

    uiGate --> review: approved
    uiGate --> build: changes requested, fix the PRs, comment goes in the task
    uiGate --> cancelled: rejected, PRs closed
    uiGate --> done: merged on GitHub

    review --> reviewGate: every PR approve, R1 to R3, or R0 without checks
    review --> merging: every PR approve, R0
    review --> build: changes requested, rounds left
    review --> reviewGate: changes requested with no rounds left, comment, or a PR left out
    review --> review: first miss, retry
    review --> person: second miss

    person --> plan: tried again at plan
    person --> build: tried again at build
    person --> review: tried again at review
    person --> reviewGate: tried again, the review did not approve

    reviewGate --> merging: approved (GM-025)
    reviewGate --> build: changes requested, fix the PRs, comment goes in the task (GM-039)
    reviewGate --> cancelled: rejected, PRs closed (GM-025)

    merging --> done: PRs merged, at deploy, posted to Slack when set (GM-025)
    merging --> reviewGate: merge failed (GM-025)
    reviewGate --> done: merged on GitHub (GM-025)
    build --> done: merged on GitHub during a fix (GM-039)

    done --> [*]
    failed --> plan: tried again
    cancelled --> [*]
```

A person can cancel a ticket from any state but done (`PATCH /v1/tickets/:id`); the diagram leaves
those edges out, and the `budget` gate's too (see [Budget](#budget)). Anything else (a report for a
station the ticket is not at, a gate decision while nothing waits) is refused with `409` and changes
nothing.

**Runs.** Forge saves every run (a `runs` row, `requested`) before it publishes
`station.requested` with its `run_id`, `ticket_id` and `agent_type` (`plan`, `code`, `review` for the
plan, build and review stations), a `run_code` when an [AI plan](#ai-plans) pays, and an `mcp_code` for its [MCP servers](#mcp-servers-of-the-agents)
while `AI_CREDENTIALS_KEY` is set. The pod only reports on that run:

- `GET .../runs/:run_id/instructions` answers `{ model, effort, context, task, system_prompt, subagents }`, in that order. `system_prompt` is
  who the agent is, from the ticket's pipeline; `task` is what to do in this run, from the
  pipeline's task wording and the ticket; `model` and `effort` are those of the station's worker,
  each left out when none is set, and `subagents` has the `name`, `model` and `effort` of each check
  and then each advisor that is on, `[]` when none is (see
  [Models and effort](#models-and-effort)). `context` is what the run reads besides its task, read
  when the instructions are asked for. Every run gets every field that has data, and a field with
  nothing is left out:

  | Field    | Holds                                                                                                                                                                                                                                                                                                                              |
  | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `ticket` | `id`, `key`, `type`, `priority` and `risk` (`level` and `reason`, as the ticket has it) when set, `tags`, `repositories`, `pull_requests` (each `repository`, `number`, `url`, and `merged` once merged) once it has one, and `artifacts` (each `id`, `type` and `name`, without content, the oldest attach first) once it has one |

  A run reads an artifact's content with `GET /v1/artifacts/:id`; the build task carries the
  plan's content itself (`{plan}`). `repositories` are the ticket's own, as
  `PATCH /v1/tickets/:id` or its plan run's `result.repositories` set them. The context is not capped: forge logs a warning for one over
  200 KB and still answers. `run` (attempt, previous error) and `review` (the latest review's
  verdicts) are not sent yet. A run that ended, or a run of a done or cancelled ticket, is `404`,
  and so is a run of a ticket whose pipeline has no task for the run's station (one created before
  pipelines had `tasks`); forge logs that one.

- `PATCH .../runs/:run_id` with `{ status: running }`, then with the output document when it ends.
  Only `requested` -> `running` and `requested` or `running` -> ended change anything; a run may end
  without running. The
  same status again, a report on an ended run or for a cancelled ticket answers `200` and changes
  nothing; the last two are logged at `warn`. The exception is a build run a cancel ended that
  reports `succeeded` late: its output is stored once, and forge closes the App's open pull requests
  it names in the ticket's repositories (see Cancel). A run of a done ticket (merged while it was still
  going) is recorded and answers `200`; the ticket stays done. When forge has a Slack channel, the merge ends
  that run as failed, and its later report does not change that. A run of `deploy` is forge's own post, so a
  report on it is `409`. A run of another ticket is `404`.
  The shapes of `result.reviews` (each `repository`, a positive `number` and a `verdict` of `approve`,
  `request_changes` or `comment`), `result.pull_requests` (each `repository`, a positive `number` and an
  `https://` `url`), `result.risk` (`level` and `reason`) and `result.repositories` (one or more
  `owner/name`, none twice) are in the contract, closed like
  artifacts: a malformed one is a `400` and the run stays open. A succeeded review without verdicts is recorded
  as `failed` with reason `invalid review output`; an unmerged pull request the review leaves out
  opens a `code_review` gate, so a person decides and the ticket is not merged. A succeeded build run is recorded as
  `failed` with reason `invalid code output` when its pull requests are missing, name a repository
  outside the ticket's `repositories` (case-insensitive), list one twice, or include one another
  ticket still in the pipeline holds. Either keeps its output and is retried like any failed run.
  A build run's pull requests are saved, `repository` lower-cased; one an ended ticket held, or an older run
  of the same ticket, moves to the newer run. A higher `result.risk` raises the ticket's risk
  before it moves, so the gates follow the new level; a lower, equal or missing one is ignored, and
  an unset risk stays unset (it already counts as `R3`). A succeeded plan run's
  `result.repositories` replaces the ticket's `repositories` before it moves, so the build run gets
  them; without one they stay as they are, and a build or review run's is not read. It may split its ticket
  into 2 to 6 `result.parts`, numbered by their place. The run fails as `invalid plan output`, and the log
  names the broken `rule`, when: there are fewer or more (`count`); a part has no title of 1 to 300
  characters, description, `done` item or repository, a repository without a name, or a field of the wrong
  type (`shape`); a part's
  repository is not in `result.repositories` (`repository_outside_plan`) or one of those is in no part
  (`repository_unused`); `waits_for` names anything but earlier parts, each once (`waits_for`); or two parts
  share a repository and the later does not wait for the earlier, directly or through others
  (`unordered_repository`). The contract does not check the parts, as a `400` would leave the run open. The agent's `error` is stored as the
  reason of a run that did not succeed, cut to 2,000 characters. U+0000 is dropped from the output
  document and the reason, since Postgres cannot store it. The body may be up to 10 MB; a larger one is
  `413`. A lock or statement timeout, or a deadlock, answers `503`, so the pod can send the report again.
  Requests and responses on these routes are logged without their bodies, which hold whole output
  documents, and a failed query is logged without its params.
- **Response:** the `200` of a report, and of `GET /v1/tickets/:id/runs/:run_id`, is the run
  (`Run` in the contract): `id`, `ticket_id`, `station`, `attempt`, `status`, `error` (its stored
  reason), `result` (the `result` of its output document as sent, except that each
  `result.artifacts` item is the attached artifact's `id`, `type` and `name`, never its content),
  `summary` (its output document's, the agent's
  final message), `job_name`, `usage` (the usage fields forge stored, under the report's names),
  `cost_usd`, `paid_by`, `fallback_reason`, and `created`, `started`, `finished` and `modified`. A field without a value is left
  out, never `null`. A report that changes nothing answers the run as it is stored.
- **Usage:** a report that ends the run may carry the agent's `usage`: `model`, `input_tokens`,
  `output_tokens`, `reasoning_tokens`, `cache_read_tokens`, `cache_write_tokens` and `cost` (US
  dollars). Forge stores each field that fits on the run, `cost` as `cost_usd`: `cost` a number
  from 0 to 999,999.999999, the token counts integers from 0 to 2^53 - 1, `model` 1-200
  characters; other fields are allowed and only kept in the output. A field that does not fit is
  skipped with a warning (`Skipped usage fields that do not fit`), and a `usage` that is not an
  object is skipped whole, so a bad cost never keeps a run from ending. `usage` on a `running`
  report is a `400` and the run stays open. A failed or incomplete run's cost counts too. The cost
  of a run an [AI plan](#ai-plans) paid for is not stored. A report that comes after the run ended
  (for example after the sweep timed it out) or repeats its status changes nothing else, but fills
  in each usage field the run has none of, so a late cost still counts. A report after the ticket
  was deleted is a `404`, so its cost is not recorded.
- **Job name and times:** any report may send `job_name` (the agent's Job, up to 253 characters);
  the first one is kept, also from a report that changes nothing else, and the run answers it.
  Forge's own clock, read once the ticket is locked, sets the run's `started` when its `running` report is recorded and `finished`
  when the report that ends it is, or when the sweep times it out.
- **Artifacts of a run:** a report never creates an artifact. The agent creates each one first with
  `POST /v1/artifacts`, with its content, and a report that ends the run (`succeeded`,
  `incomplete` or `failed`) carries only their ids in `result.artifacts`, a list of 0 to 50 items
  that are `{ "id" }` and nothing else. Example:
  `{ "status": "succeeded", "result": { "artifacts": [{ "id": "9c2f4b1e-..." }] } }`.
  In the transaction that records the report, each artifact is attached to the ticket unless the
  ticket has it; the link's `user_id` is `*` (the agent). The list stays in the run's output
  document, each item with the artifact's `type` and `name` added; the content is at
  `GET /v1/artifacts/:id`. An item that is not valid (any field but `id`, or an `id` that is not a
  uuid) is a `400`, and so is an id that is no artifact: nothing is saved and the run stays open.
  A `running` report that has `result.artifacts`, an empty list included, is a `400` too. A report
  that would leave the ticket with more than 50 artifacts is a `409`: nothing is saved, the report
  is not recorded and the run stays open, so the pod can send it again after a person removes
  artifacts from the ticket. A run that ends after its ticket is done is recorded, so its
  artifacts are attached too. The rest of `result`, beyond
  `reviews`, `pull_requests` and `risk` (as above), never answers `400`, and a `result` that is
  not an object carries no artifacts. No Kafka event is sent for an artifact.
- **Events:** while its agent works, the pod sends `POST .../runs/:run_id/events` every few seconds with
  what is new: 1 to 500 events of `seq`, `time`, `type` (`step`, `tool` or `error`) and `text` (up to 300
  characters). `seq` counts up in the run from 1 to 5000, so a batch sent twice adds nothing and a run has at
  most 5000 events. An event's `time` is stored as sent, but never later than forge's clock. It takes no lock on
  the ticket and does not change the run's `modified`, which the timeout sweep reads. A run takes events until 5
  minutes after its end (`409` later), as the pod sends its last ones while it reports. Anyone signed in reads
  them with `GET .../runs/:run_id/events?after=<seq>`: `has_events` stays `true` after they are deleted, so a
  deleted log can be told from a run that never had one, and `kept_days` is `RUN_EVENTS_TTL_DAYS`.
- **Headers:** all these run routes need a non-empty `X-Request-Id`, like the ticket, gate and artifact
  routes; a call without it is a `400`.

**Timeouts.** Every `RUN_SWEEP_INTERVAL` ms the sweep fails runs still `requested`
`RUN_REQUESTED_TIMEOUT` ms after they were created, or still `running` `RUN_RUNNING_TIMEOUT` ms after
they started, with reason `timeout`, and the normal retry follows. A post to [Slack](#slack) gets two
minutes instead. A timeout counts as `incomplete`
for the retry rules, so it never fails the ticket. This covers pods killed before they could report
and `station.requested` events that never reached Kafka. It looks only at runs of the station an
`in_progress` ticket is at. It locks each ticket with `SKIP LOCKED`, so a ticket a live report holds
waits for the next tick, and under that lock it skips a run that ended or started since it was
listed, so several replicas can sweep at once. One sweep fails at most 100 runs; the next takes the
rest. A tick is skipped while the last sweep still runs, and shutdown waits for it, stopping it
between runs. With `RUN_QUEUE=poll` forge publishes nothing: a run stays `requested` until
forge-controller asks for it and its agent reports, under the same timeout. The same sweep starts the ready tasks of [epics](#epics), and ends by deleting the run events older than `RUN_EVENTS_TTL_DAYS` days, however
their run ended. A `station.requested` publish retries 3 times within about a second, so a Kafka outage
cannot hold a request or the sweep for minutes. While the month's budget is used up the sweep does
not fail LiteLLM runs still `requested`; those on an AI plan and running runs time out as before (see [Budget](#budget)). The
bounds below are checked at startup.

Every TicketsService transaction sets `lock_timeout` (5s), so a stuck lock fails a request instead of
hanging it; `DATABASE_STATEMENT_TIMEOUT` bounds every statement. Each ticket move is logged at
`info`, or at `warn` when the ticket fails or waits for a person without a gate.

### The runs of a polling controller

With `RUN_QUEUE=poll` forge needs no Kafka: forge-controller asks `GET /v1/controller/runs` for its work,
with `Authorization: Bearer <CONTROLLER_TOKEN>` and no session. With `RUN_QUEUE=kafka` there is no such route.

- **`requested`** has every run that waits for its agent, the oldest first, each with the fields of its
  `station.requested` message. Reading changes nothing, so a run is there on every call until its agent
  reports, also after a restart of forge; the controller must not start it twice. A run on a plan that
  waits while `AI_CREDENTIALS_KEY` is gone is logged and left out, and fails once it times out.
- **`ended`** has the runs of `?running=<run_id>,<run_id>` that are over: finished, cancelled, timed out,
  of a deleted ticket, or not known to forge. The controller stops what still runs for them.
- **Headers:** `X-Request-Id` may be left out here. The token is checked before the query: `401` without
  the right one, `400` for a `running` that is not a list of ids.
- The answer has the codes that open a run's tokens, so forge never logs its body.

## Pipeline config

The pipeline is config as code: one YAML file, `chart/forge/pipeline.yaml`, says who does the work
(`agents`: title, description, `system_prompt`, optional `model`, `effort` and `skills`), what they can install
(`skills`), what tells an agent its role in a run (`briefs`: `work`, `rework`, `check` and `advise`, and
`station`, the template of a run's system prompt), what a run of each station is asked to do (`tasks`), what
runs at each station (`stations`: a `work` agent, its `checks` and its `advisors`, and `off` for
the ones switched off), where a person decides (`gates`) and which path
each risk level takes (`risks`). `system_prompt`, `content`, the briefs and the tasks are block scalars, so a change to one
sentence is one changed line in a pull request. Every key and name is lowercase snake_case, apart
from the risk levels `R0` to `R3` and the free-text `title`.

- **Read only.** Forge has no route that writes it. A change is a pull request to the file and a
  rollout. An admin can save another model and effort for an agent, which forge keeps in its database
  (see [Models and effort](#models-and-effort)).
- **Loaded at boot.** Forge reads the file at `PIPELINE_CONFIG_PATH` once, validates it and keeps
  it in memory. When the file is missing, is not YAML or breaks a rule, forge logs every problem
  and exits with code 1. The shape is checked first (unknown `version` or field, station keys,
  titles, snake_case names, models, effort levels, `max_attempts` and `max_rounds` from 1 to 5, the five
  briefs, a task for each of the four stations), then the texts and the names (an empty brief, task, system prompt or skill content, a placeholder forge does not fill in that text, a skill over 64 KB, a station naming an agent
  that is not defined or naming one twice, `off` naming an agent that is not one of the station's
  checks or advisors, an agent listing a skill that is not defined, a risk listing a gate that is
  not defined, a risk listing `ui_check` while the build task has no `ui_changes`), so a file with problems of both kinds reports them in two starts. Last, forge
  builds each station's system prompt, which is the same for every ticket: one over 200 KB fails
  the start with the station named, so a prompt too long never fails inside a pod.
- **Deployed as a ConfigMap.** The chart renders the file into a ConfigMap and mounts it at
  `/etc/forge/pipeline.yaml`; a checksum annotation restarts the pods when it changes. The image
  holds no copy. `pipeline.existingConfigMap` mounts your own ConfigMap instead (see
  [Deploying with Helm](#deploying-with-helm)). Locally, `./loadEnv.sh local` points
  `PIPELINE_CONFIG_PATH` at the file in the repo.
- **Served resolved.** `GET /v1/pipeline` answers the loaded pipeline in its resolved form: the
  four stations in order, each agent whole (its system prompt, its skills, the `model` and `effort` its
  next run gets when they are set, with `model_from` and `effort_from`, and `enabled` on a check or an advisor), the gates as a list, `version`, `briefs`,
  `tasks`, `risks` and `defaults` as in the file, and `config`, the sha256 of the file.
- **Briefs and placeholders.** A brief tells an agent its place in the run: `work` for the
  station's worker, `check` for each check, `advise` for each advisor. The worker also gets
  `rework` when a check can send work back: the station has a check on and more than one round
  (so not review, whose `max_rounds` is 1, nor deploy, which has no checks). Forge writes no
  sentence of what an agent reads: it only fills placeholders, and each text takes its own:

  | Text                                                            | Placeholders forge fills there                                  |
  | --------------------------------------------------------------- | --------------------------------------------------------------- |
  | An agent's `system_prompt`; `work`, `rework`, `check`, `advise` | The run's: `{station}`, `{max_rounds}`, `{check_count}`         |
  | `briefs.station`                                                | The run's, and `{worker}`, `{checks}`, `{advisors}`, `{skills}` |
  | A task's `task`                                                 | The ticket's                                                    |
  | A task's `changes`                                              | The ticket's, and `{comments}`                                  |
  | The build task's `ui_changes`                                   | `{comments}`                                                    |
  | A task's `conflicts`                                            | `{conflicts}`                                                   |

  `{check_count}` counts the checks that are on. Forge refuses to start on any other `{name}` in
  a text, so a run gets finished texts. Filling is one pass: a placeholder inside a filled value
  (a description containing `{title}`) stays as literal text. Skills are not filled.

- **A run's system prompt.** `system_prompt` is `briefs.station`, the one template of every
  station, filled from the ticket's copy for the run's station. It holds no ticket text, so it is
  the same for every ticket at that station. Its four blocks are the only thing forge assembles:

  ```
  {worker}     <worker skills="…">
               <the work agent's system_prompt>

               <the work brief>

               <the rework brief>
               </worker>

  {checks}     <check name="…" model="…" effort="…" skills="…">
               <its system_prompt>

               <the check brief>
               </check>

  {advisors}   <advisor name="…" model="…" effort="…" skills="…">
               <its system_prompt>

               <the advise brief>
               </advisor>

  {skills}     <skill name="…">
               <content>
               </skill>
  ```

  `{checks}` and `{advisors}` hold one block per agent that is on, a blank line between them, and
  nothing when none is on, so the template has to read well for a station without them. After
  filling, a run of three or more newlines becomes one blank line and the end is trimmed, so an
  empty block leaves no gap and the prompt does not end in blank lines (the same goes for such a
  run inside an agent's own text). `{skills}`
  holds each skill those agents name, once, in name order. A block's tag names the skills its
  agent uses, and has no `skills` when it uses none. A check's or an advisor's tag also names
  the model and the effort it runs on, after its name, when it has them; the
  worker's tag does not, since they are the answer's `model` and `effort`. The worker starts each check and advisor as
  its own subagent and hands it its block, as the template tells it to; the rounds are the
  worker's to keep, not forge's. Headings inside an agent's own text are left as they are: the
  blocks, not the heading levels, mark where a part starts and ends.

- **A run's task.** `tasks` has one entry per station (`plan`, `build`, `review`, `deploy`), each
  with a `task` and an optional `changes`, `ui_changes`, `conflicts` and `failed_checks`. `task` in the answer is the entry's `task`, filled from
  the ticket as it is when the instructions are asked for, so a retry after an edit sees the edit:

  | Placeholder      | Filled with                                                                       |
  | ---------------- | --------------------------------------------------------------------------------- |
  | `{key}`          | The ticket's key, e.g. `GM-042`                                                   |
  | `{title}`        | As stored                                                                         |
  | `{description}`  | As stored                                                                         |
  | `{dod}`          | One `- ` line per item                                                            |
  | `{tags}`         | Comma-separated                                                                   |
  | `{type}`         | As stored                                                                         |
  | `{priority}`     | As stored                                                                         |
  | `{risk}`         | The level only, e.g. `R1`; `R3` when unset, as the pipeline counts it             |
  | `{repositories}` | One `owner/name` per line                                                         |
  | `{plan}`         | The content of the ticket's latest artifact of type `plan`, the last one attached |

  The values go in as plain text, with nothing around them: the task is the message where the
  agent expects the ticket. An empty text or list fills in as `(none)`, and so does `{plan}` for a
  ticket with no plan artifact. Forge reads the plan once per instructions
  request.

  The entry's `changes` follows its `task`, after a blank line, once a person decided the
  station's gate `changes_requested`: `plan_approval` for plan, `code_review` for build and for
  review, none for deploy. So planning again is the plan task with the comments, and a fix is the
  build task with the comments. `{comments}` is one item per such decision, oldest first, every
  one of them: its comment, or `(no comment)` when it is blank, then when it was decided, not by whom: the agent does not need to know. A
  comment of several lines stays one item: its later lines are indented by two spaces:

  ```
  - Split the migration into two steps (2026-12-16T09:30:00.000Z)
  ```

  For the plan task, the [plan comments](#plan-comments) sent with a decision follow in its item, by
  line, each with the heading it is under and its quote. `(on an earlier version)` marks one whose lines
  are not those of the plan in this task:

  ```
  - (no comment) (2026-12-29T10:00:00.000Z)
    - Lines 12-14 · Data model (on an earlier version), quoting:
      > Add a column `sent`
      > and backfill it
      Split this into two migrations
  ```

  A build run then gets the entry's `ui_changes` once a person asked for changes at
  [Check the UI](#check-the-ui). Its `{comments}` has the same items, but only the decisions since the last
  approved `ui_check`: an approved round is settled. A review run does not get them.

  After that come the entry's `conflicts` while an unmerged pull request of the ticket
  conflicts with its base branch (see [Merge conflicts](#merge-conflicts)), and last its
  `failed_checks` while one has failed checks. `{conflicts}` is one item per pull request:

  ```
  - grey-mother/forge#12: conflicts with its base branch main
  ```

  The default plan task names no repositories: the plan agent finds them and sets the ticket's
  `repositories` with its report's `result.repositories`, which the build task lists. The default build task has the plan under
  `## Plan`, and the plan's `changes` has the earlier plan under `## The earlier plan`, so a
  revision sees what it changes. The review task has no plan: it reviews the pull requests
  against the ticket. A ticket stamped before `{plan_url}` was removed keeps it in its
  pipeline copy, where it stays as written. Every ticket starts at plan, whatever its risk: the
  build needs the plan's repositories. A copy stamped while `R0` still had `skip: [plan]` keeps
  that line, and forge ignores it. A build or a review run of a ticket with no plan artifact
  still gets its task, and forge logs a warning. A task is not capped, since every comment is sent: forge logs a warning
  for one over 200 KB and still answers. It also logs one when a plan task has no `changes`, so the sent
  plan comments did not reach the agent.

- **A run's model and effort** are looked up when its instructions are read, not in the ticket's copy
  (see [Models and effort](#models-and-effort)). The chart's pipeline sets
  `defaults.model` to `claude-opus-5-6` and `defaults.effort` to `medium`, so without a saved setting every run gets both.

- **Stamped on every ticket.** A new ticket stores the resolved pipeline (the `tickets.pipeline`
  column) and answers `pipeline: { id, config, version }`: the ticket's pipeline id, and the
  sha256 (`config`) and schema version of the file the copy came from. From then on its gates, retries and
  its runs' instructions come from that copy: a later rollout does not change a ticket
  in flight. A ticket that waited in the backlog is stamped again when a person starts it, so it runs on
  the pipeline loaded then, not on the one it was saved under. When that one has no approval gates for the
  ticket's risk and the old copy did, starting it needs the permission `risks:ungate`. A task of an epic keeps
  its copy, as its plan was approved under it. The exception is the model and effort of each agent, which are today's: a release that
  changes `defaults.model` or `defaults.effort`, or a setting an admin saves, also changes the next run of a ticket in flight. Every ticket has its copy (the column is `NOT NULL`).
- **Not used yet.** The `deploy` station's `promoter` is loaded and validated, and no run starts it.
  Forge itself reads the gates `plan_approval`, `ui_check` and `code_review`, and `max_attempts`.

## Models and effort

An admin can save which model, and which effort, each worker, check and advisor runs on, with
`PUT /v1/pipeline/agents/:name/settings`. The next run of any ticket uses it, also of one that exists
already.

- **The order,** for the model and the effort apart: what an admin saved (the `model_settings` table),
  the agent's own `model` or `effort` in the loaded `pipeline.yaml`, its `defaults`, none.
  `GET /v1/pipeline` answers the result, and `model_from` and `effort_from` say `agent` (saved, or the
  agent's own in the file) or `default`. An agent of an old ticket that the loaded pipeline no longer has
  keeps the model of the ticket's copy, unless one is saved for it.
- **Saving.** A field left out keeps its saved value, and `null` clears it. A model must be in
  `GET /v1/models`, and the effort one that the resulting model supports: `400` names what it can be. A
  model cannot be checked before forge got a first list, which is `503`; an effort alone can be saved and
  anything cleared without the gateway.
- **An effort the model does not support** is left out of the run, and never fails it: a default for
  every agent, say, or one saved alone before the agent's model changed. A model and an effort saved together
  were checked as a pair and are sent as they are.
- **The list of models** is the LLM gateway's: `GET {LLM_BASE_URL}/models` with `LLM_API_KEY`, the ids
  with `claude` in them. A new model shows up by itself. It serves runs on a Claude plan too. Forge asks
  only when `GET /v1/models` is read or a setting is saved, keeps the answer for a minute in each pod, and requests
  at the same time share one call. When the gateway does not answer, the last good list stays,
  `metadata.available` is false and `metadata.error` says why. Starting forge, `GET /v1/pipeline` and a
  run's instructions never call it.
- **Without a gateway** (`LLM_BASE_URL` set but empty) the list is `Models.BUILT_IN` in
  `src/helpers/constants.ts`, with `metadata.source` `builtin` and no `fetched`. A setting is checked against it.
  Add a new model there by hand.
- **Effort levels** come from `Models.EFFORTS` in `src/helpers/constants.ts`, a table by model family, so a
  new model of a family needs no change. Levels that the gateway declares for a model
  (`capabilities.effort`, as Anthropic's Models API does; LiteLLM does not) win over it. A name no row
  knows takes no effort:

  | Models                                                           | Effort levels                           |
  | ---------------------------------------------------------------- | --------------------------------------- |
  | Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5, Fable, Mythos | `low`, `medium`, `high`, `xhigh`, `max` |
  | Opus 4.6, Sonnet 4.6                                             | `low`, `medium`, `high`, `max`          |
  | Opus 4.5                                                         | `low`, `medium`, `high`                 |
  | Sonnet 4.5, Haiku 4.5 and older models                           | none                                    |

  Checked in December 2026 against Anthropic's
  [effort page](https://platform.claude.com/docs/en/build-with-claude/effort) and the `claude-api` skill of
  [anthropics/skills](https://github.com/anthropics/skills).

## Epics

A plan may propose 2 to 6 tasks (`result.parts`). Such a plan waits at its `plan_approval` gate on every risk
level, `R0` too, as a person chooses how it is built:

- **The choice.** `PATCH /v1/gates/:id` with `status: approved` needs `split`. `false` builds the ticket as one,
  as a plan without tasks. `true` makes one ticket per task and the ticket becomes their epic. The choice is not
  kept on the gate.
- **A refused `split`** is a `400` that saves nothing: it is missing for a plan with tasks, or it is sent for a
  plan without tasks, with another decision, or at another kind of gate, `false` too.
- **What a task gets.** From the plan: its title, description, `dod` (its `done` items), repositories, what it
  waits for and `start_by_hand`. From the epic: creator, organization, origin, type, risk, tags, priority,
  project and its copy of the pipeline. Its description starts by saying which task of the plan to build. It
  has the epic's latest plan and its other artifacts attached, but no older plan. All tasks are made in the
  transaction of the decision, or none.
- **Starting.** A task starts at `build`, also when a person starts it, and never has a plan run. Forge starts
  one when all it waits for is `done`, unless the epic is paused, cancelled or the task is `start_by_hand`. Only
  `done` counts: a task at a `ui_check`, in a fix for its review, or with one of two pull requests merged holds
  back those behind it.
- **When.** Right after the split, after a task ends, when the pause is taken away, and at every sweep, which
  covers a start that failed or was cut short. The epic's row is locked first, so two tasks that end together
  start the next one once.
- **A task that failed or stopped** keeps the epic open until a person tries it again or cancels it. A task
  behind a cancelled one never starts by itself: start it with `start_anyway`, or cancel it.
- **The end.** The epic is done when all its tasks are done or cancelled and one at least is done, and cancelled
  when all are cancelled, also while it is paused. Cancelling the epic stops further starts; its running tasks go
  on. Each task has its own cap (`BUDGET_TICKET_CAP_USD`).
- **Deleted.** The tasks of a deleted epic are ordinary tickets. When all tasks of an open epic are deleted,
  nothing ends it: a person cancels it.

## Slack

With `SLACK_CHANNEL` and `SLACK_BOT_TOKEN` set, a ticket whose pull requests are all merged goes to the
`deploy` station and forge posts it to that channel: its key and title, its risk and its pull requests. The
ticket is done once the message is posted or has failed. A done [epic](#epics) is posted with how many of its
tasks were merged and cancelled instead; a cancelled one is not posted. Without a channel it is done at once. Releasing,
rolling out and monitoring come later; forge does not deploy anything yet.

- **Setup.** Create a Slack app with the bot scope `chat:write`, install it, invite it to the channel and
  use its bot token. Forge does not start with a channel and no token.
- **The run.** Each post is a run of `deploy` that forge itself makes: no agent, no pod, no cost, and no
  budget holds it. Its `result` has `channel`, `channel_id`, `ts` and `permalink`; `channel_id` and `ts` are
  what Slack needs to update the message later.
- **A post that fails** does not hold the ticket: it is done without it, as its code is merged already. The
  run's `error` says why, such as `Slack refused it: not_in_channel`, and forge does not post that ticket again.
- **When Slack is down**, answers `429` or `503`, or cannot be reached, the run stays open and the sweep posts
  again about two minutes later, up to the pipeline's `max_attempts` (2 as shipped). No answer within 10 seconds
  is a failure instead, as Slack may have the message.
- **Posted twice, rarely.** When forge is killed between Slack's answer and saving it, or cannot reach its
  database for about 10 seconds then, the run stays open too, so the sweep posts again.

### Daily report

With `DAILY_REPORT_ENABLED` on, forge posts one report a day to `SLACK_CHANNEL`, on the days and at the time
of the `DAILY_REPORT_*` settings: Sunday to Thursday at 17:00 in Israel, unless set otherwise. No agent makes
it and it needs no other Slack scope or GitHub permission.

- **What it says.** The releases of Forge with the components whose version changed, the tickets that became
  done with the first sentences of a pull request's `## Summary`, the tickets agents work on, and the gates
  that wait for a person. An empty section is left out. A section shows 20 items at most; the rest is counted
  and linked to the board.
- **What it covers.** Everything since the last report that was posted; the first one covers 24 hours. It ends
  2 minutes before it is made, so a ticket saved at that moment falls in one report and never between two.
- **A quiet day.** With nothing released or merged nothing is posted, and the next report covers that time too.
- **Once a day.** A row in `daily_reports` is claimed before the post, so of several pods one posts. A forge
  that was down at that time posts later the same day, never the day after.
- **When Slack is down** the sweep posts again until midnight. Any other failure, also no answer within 10
  seconds, is final for the day: it is logged, and the next report covers its time.
- **When GitHub cannot be read** the report goes out without that part, and the log says which. When the list
  of releases is what cannot be read, those releases are in no later report either.
- **Posted twice, rarely**, for the same reason as a ticket's message above.

## Budget

`GET /v1/budget` answers the spend of the current UTC calendar month against the limits in
`BUDGET_MONTHLY_USD` and `BUDGET_TICKET_CAP_USD`. The runner controller reads it before it starts a
run, and waits while `allowed` is false.

```json
{
  "month": "2026-12",
  "spent_usd": 503.25,
  "allowed": false,
  "monthly_usd": 500,
  "remaining_usd": 0
}
```

- **Spend.** `spent_usd` sums `runs.cost_usd` of the runs whose `finished` falls in the month, from
  its first millisecond (UTC) up to, not including, the next month's. The runs of deleted tickets
  count too: their rows stay.
- **Limits.** Both settings are optional; a limit that is not set is left out of the body, and
  `remaining_usd` with the monthly one. `allowed` is false only when `BUDGET_MONTHLY_USD` is set and
  `spent_usd` has reached it, so with no limits it is always true. `remaining_usd` is
  `monthly_usd - spent_usd`, never below 0. A limit of `0` allows nothing. `BUDGET_TICKET_CAP_USD`
  holds one ticket's runs at a `budget` gate (below), not the month's.
- **AI plans.** A run its creator's [AI plan](#ai-plans) pays for spends no budget: it adds nothing to
  `spent_usd`, starts on a ticket at its cap, and is not held in a month over its limit. A retry
  on LiteLLM counts as any other run.
- **Soft limit.** A run's cost is known only once it ends, so runs already going can take the month
  past its limit. This is accepted.
- **The ticket cap.** With `BUDGET_TICKET_CAP_USD` set, a move that would start a run (the next
  station, a retry, a gate approval that starts one) checks the ticket's `cost_usd` first. Once it
  has reached the ticket's cap, the ticket waits at a new `budget` gate at the station of the run it
  holds, and no run is requested. The cap is the higher of `tickets.cost_cap_usd` (null until a
  `budget` gate is approved) and `BUDGET_TICKET_CAP_USD`. So raising the setting lifts the caps
  approved under a lower one, and lowering it never lowers a cap already approved. Raising it does
  not close a `budget` gate already open: that one still needs a person's approval.
  - Approving the gate requests the held run and sets `cost_cap_usd` to the ticket's spend then plus
    `BUDGET_TICKET_CAP_USD`, so the ticket gets one more cap's worth of spend. It is kept at most
    999999.999999, the column's largest value.
  - Like every gate, only a signed-in approver or admin decides it.
  - Rejecting it cancels the ticket like a person's cancel: its unmerged pull requests are closed,
    and it is a `409` once one of them is merged.
  - `changes_requested` is a `400`: there is nothing for an agent to change.
  - Merges and cancels are never held: forge's own merge, a pull request merged on GitHub (which
    also closes an open `budget` gate as approved, by `github:<login>`) and a person's cancel.
  - The cap is checked after the fact, so a ticket can go over it by one run. A run that reports no
    cost counts as 0. Unset, nothing is held.
- **Headers.** `X-Request-Id` is required (`400` without it); no session and no `X-User-Id`, like the run routes.
- **Network.** With `networkPolicy.enabled`, `networkPolicy.controller` lets the runner controller
  reach `GET /v1/budget` by default (see [NetworkPolicy](#networkpolicy)). Real authentication is
  GM-050.
- **The sweep holds requested runs.** While `allowed` is false the controller holds their
  `station.requested` messages on purpose, so the timeout sweep does not fail runs still
  `requested`: failing them would strand their tickets and later start Jobs for ended runs.
  `running` runs still time out, and so do requested runs on an AI plan, which the controller does
  not hold. Once the month has room again, a requested run's timeout counts
  from then: with `BUDGET_MONTHLY_USD` set, requested runs are not timed out until
  `RUN_REQUESTED_TIMEOUT` has passed since the later of the month's start and the pod's start. Room
  comes back at the month's rollover or when the limit is raised, which is a rollout, so this needs no
  stored state. The pod's start is each pod's own: the floor covers a raised limit only because a
  rollout restarts every pod, and a pod that has not restarted still times requested runs out from
  the month's start. The cost: each month start, and each pod restart while there is room, holds
  requested runs for up to one `RUN_REQUESTED_TIMEOUT`.
- **A failed read.** When the sweep cannot read the spend it logs the error and holds requested
  runs, as the controller waits when it gets no answer; running runs and merges are swept as usual.
  With no monthly limit the sweep reads nothing and nothing changes.
- **Rollout.** Older pods still fail held runs, so set a limit only once every pod runs this version.
- **Unblocking a month.** Raise `BUDGET_MONTHLY_USD`; don't unset it. Without a limit there is no
  restart floor, so the first sweep on the new pods fails every held requested run older than
  `RUN_REQUESTED_TIMEOUT`.

## Waiting for checks

A build run that succeeds does not request the review yet: the ticket stays `in_progress` at
`build`, with no open run, until the checks (CI) of its pull requests finish. Every check counts,
required or not, and forge does not look at what one does: a pull request is green or it is not.

- **Ready first.** The agent opens drafts, and a repo may skip checks on a draft. So the first sweep
  marks the drafts the App opened ready for review, which may notify reviewers, and the next one
  reads the checks.
- **Reading them.** Each sweep reads the last commit's check runs and commit statuses from GitHub,
  from `CHECKS_GRACE` ms after the build ended. When a check ran more than once, its latest run
  counts, unless that one was skipped. A run cancelled for a newer one of its workflow does not count.
  `SUCCESS`, `NEUTRAL` and `SKIPPED` pass; anything else that finished fails. Forge waits
  until the checks of every pull request finished. A workflow run that is queued has not finished,
  and one that ended without a job (an invalid workflow file) failed.
- **Green, or no checks:** the review is requested, unless a person has to
  [check the UI](#check-the-ui) first. An `R0` ticket with a pull request that has no
  checks, or only skipped ones, opens a `code_review` gate after its review, where it would have merged.
- **Failed:** a build run is requested, a fix run on the same pull requests. Its `task` ends with
  the build entry's `failed_checks`: each failed check and its link. After `CHECKS_MAX_ROUNDS` such
  runs in a row the ticket waits at a `code_review` gate, `R0` too. So does a ticket whose pipeline
  copy has no `failed_checks` wording, at once. The count starts again when the ticket changes
  station and when the checks pass, so the rounds a person asks for at `ui_check` take none of them.
- **Not finished** `CHECKS_TIMEOUT` ms after the build ended: a `code_review` gate, `R0` too. While
  GitHub cannot be read forge keeps waiting, up to the same limit; it never takes that for a pull
  request without checks.
- **Closed on GitHub meanwhile:** a `code_review` gate, `R0` too. One merged there is recorded, and
  forge waits for the others (see [Merged by hand](#merging-and-the-github-hook)).
- **Before a merge** forge reads them again, only for the pull requests the approval was for. When one
  of those has a failed or unfinished check, cannot be read, was closed, is a draft again (forge marks
  it ready), or has no checks where it had some before, or [conflicts](#merge-conflicts) with its base
  branch, none is merged and its `merge_error` says why. A commit pushed after that read makes GitHub refuse the merge. Forge cannot override a red check: a person merges on GitHub.
- **On the ticket.** Each of `pull_requests` has `checks`: a `status` (`pending`, `passed`, `failed`
  or `none`) and the `failed` ones, each with a `name` and a `url`.

The GitHub App needs Checks, Commit statuses and Actions read for this. Without them every read fails,
and each build waits `CHECKS_TIMEOUT` for a person: add them before upgrading.

## Check the UI

When the checks of a build pass, or there are none, a ticket with screenshots waits at a `ui_check` gate
before its review. It stays at `build`, `waiting`. Screenshots are the artifacts of type `image` with an
`image` (`screen`, `size` and `stage`), which the build run reports.

- **When it opens.** The ticket's own pipeline copy lists `ui_check` for its risk (`R1` to `R3` in the
  chart's), it has a screenshot, and a person did not approve the screenshots yet: no `ui_check` was
  decided, the last one was not approved, or a screenshot was saved after that approval. So it opens
  again after every build that changes were requested of, also when that build saved no new screenshots.
  `R0`, a ticket without screenshots and one stamped before the gate existed go straight to review.
- **Approved:** the review is requested.
- **Changes requested:** a build run on the same pull requests, with the comment in its `task` through
  `ui_changes`. The comment is required (`400` when it is missing or blank). The board writes one block per
  screenshot, `### <screen>, <size>` and the text below it, and the rest under `### Anything else`. Forge
  stores it as text and does not parse it.
- **Rejected:** the ticket is cancelled and its unmerged pull requests the App opened are closed.
- **Not opened** when the checks failed for the last time, did not finish or a pull request was closed:
  those go to `code_review`, as before.
- **It does not guard the merge.** A risk that lists only `ui_check` counts as one without a gate for the
  permission `risks:ungate`, since the gate opens only with screenshots.

The board must know the gate before forge opens one: deploy a forge-ui with Check the UI first. Before a
rollback to a forge without it, decide the open `ui_check` gates.

## Merging and the GitHub hook

**Forge merges.** When review approves an `R0` ticket, or a person approves its `code_review` gate,
forge reads their checks (see [Waiting for checks](#waiting-for-checks)), then squash-merges each of
its pull requests that is not merged yet and that the approval was for, after the commit. The PR title is the commit title. One
already merged is only recorded. When
every one is merged, the ticket is done at `deploy`, after its post to [Slack](#slack) when forge has a channel. When one fails (branch protection, a required
check still pending, a conflict), its `merge_error` is saved and the ticket waits at a new
`code_review` gate, `R0` too: approve it to retry the unmerged ones, reject it to cancel the ticket,
or merge by hand on GitHub. Cancelling it with `PATCH` instead is a `409` once one of its pull
requests merged. A merge cut short (a pod stopped mid-merge) is merged again by the sweep after
`RUN_MERGE_TIMEOUT`. A GitHub outage during a merge is a failed merge too: the ticket waits at a
`code_review` gate for a person, it is not retried on its own.

**Merging only some.** An approval of a `code_review` gate can name `pull_requests`, each a
`repository` (in any case) and a `number`. Forge reads and merges only those: a red check on another
does not hold them back. The ticket then waits at a new `code_review` gate for the rest, unless none
is left. The choice is saved on the gate with the decision, so the sweep that merges again
after a pod stopped merges the same ones. An approval that names none is for all that are unmerged. A
`400`, which merges nothing, answers a choice on another gate or with another decision, an empty one, and
one with a pull request that is not the ticket's or is already merged. Before a rollback to a forge that
does not know the choice, let such merges end: its sweep would merge all.

**The ticket shows its pull requests.** A ticket, read alone or in the list, carries
`pull_requests`: those of its latest succeeded build run and those merged before it, each with
`repository` (lower-cased), `number`, `url`, `merged` (when Forge first saw it merged; left
out until then), `merge_error` (why the last merge failed, or why forge starts no run for a
conflict; left out without one), `conflicts_with` (the base branch it conflicts with; left out
without a conflict) and `checks`,
ordered by repository, then number; `[]` before any.

The response to the request that starts a merge (the `R0` review run's report, the `code_review`
approval) waits for GitHub, so its latency depends on GitHub's. A client that times out and sends it
again changes nothing: the report or decision was already applied, and the merge goes on.

**Changes requested.** A `code_review` gate decided `changes_requested` keeps its comment and
requests a build run, a fix run. Its `task` is the build task followed by the build entry's
`changes`, with every `code_review` decision that asked for changes, oldest first; the default
wording tells the agent to push its fixes to the ticket's existing pull requests and open no new
one. Forge names no branch and no pull request in it: the agent reads them from the ticket. A fix run is retried like any build run, up to the pipeline's
`max_attempts`. Review then runs again, its `task` followed by the review entry's `changes`. When it asks for
changes, its [rounds](#review-rounds) start from the beginning. When it approves, a new `code_review` gate opens if the
ticket's pipeline has one for its risk; without one (`R0`) forge merges. A pull request merged on
GitHub during the fix round still finishes the ticket. A rejected `code_review` cancels the ticket
and closes its unmerged pull requests the App opened (best effort: a failure is logged).

**Merged by hand.** Every `RUN_SWEEP_INTERVAL` ms forge asks GitHub about each unmerged pull request
of the tickets in progress or waiting at `build` or `review`, at a gate or not. This needs no hook and
no public address. Once every pull request of the ticket is merged, the ticket is done at `deploy`, after
its post to [Slack](#slack) when forge has a channel,
and an open `ui_check`, `code_review` or `budget` gate closes as approved, decided by `github:<login>` of
whoever merged.

Only a pull request that the App opened, and that merged after its build run was requested, counts, as
an agent may report any number. One that had merged before, or that a person opened, does not finish
the ticket: at `build` it opens a `code_review` gate, and approving that finishes it. The hook does not
check who opened a pull request.

**What it costs.** Each forge replica asks for itself. In an hour at the default 60 seconds, one
replica makes 60 REST requests for each unmerged pull request, so 3 replicas reach the App's limit
(5,000 or more an hour, shared with the agents) at about 28 of them. The reviews and the checks are read over GraphQL,
which has a limit of its own. With many tickets open at once, raise `RUN_SWEEP_INTERVAL`.

**Reviewed on GitHub.** The same sweep reads the reviews of the pull requests of each ticket that
waits at a `code_review` gate, so a person can decide there instead of in forge. Only people who can
push to the repository count, never an App. **They need no account in forge:** whoever can push to a
repository can approve a ticket's merge into it, whatever their role in forge. Per pull request, each
person's latest approval counts, if they sent it after the gate opened, and all the changes they
requested until they approve or the request is dismissed:

- **Every pull request approved:** once their checks have finished, the gate closes as `approved` and
  forge merges. The approval must be of the last commit, and forge merges only that commit: when
  another is pushed before the merge, the ticket waits at a new gate. A request for changes to that
  same commit holds the approval back until that person approves or it is dismissed, also once a fix
  run got it.
- **Changes requested on one of them:** the gate closes as `changes_requested`, with the review's text
  and its comments on files as the comment, and a fix run starts. It does not wait for other
  reviewers. A request sent before the gate opened counts too, whatever commit it was of, unless a fix
  run already got it or a person approved that pull request in forge after it: an approval of only some
  leaves the requests on the others open. The comment holds up to 50 file comments
  a review and 10,000 characters in all, and says so when some are left out.
- **One of them closed without being merged:** the gate stays open for a person to decide, in forge.
- **Before every merge,** at `R0` too, forge reads the reviews again. A request for changes that no fix
  run got, or an approval taken back, stops the merge and opens a `code_review` gate. Changes requested
  then start a fix run from that gate.
- After a merge that failed, the new gate needs a new review, or a decision in forge.

The gate is decided by `github:<login>`. The other gates have no pull request to review: they are
decided in forge. The hook does not report reviews, so they take up to a sweep.

**When you upgrade** to the first version that reads reviews, approvals already on GitHub take effect
at once: a ticket that waits at a `code_review` gate is merged if its pull requests were approved
after that gate opened.

**The hook** is optional: it reports a merge by hand at once, instead of at the next sweep.
`POST /v1/hooks/github` takes the GitHub App's webhook deliveries:

- `X-Hub-Signature-256` is checked first, against the webhook secret of every GitHub App forge
  has (`GITHUB_WEBHOOK_SECRET`, or each organization's `webhook-secret`): missing, malformed or
  made by no secret is `401`, and so is every request while no App has a secret. No header of the
  delivery chooses the secret. A delivery then counts only for the organizations of the App whose
  secret signed it: a pull request of another organization answers `200`, is logged as a warning
  and changes nothing, so one organization's secret never moves another's ticket. Then the body is
  validated. The body may be up to 10 MB, as a run report may; a larger one is `413`, from the body
  parser, before the signature is checked. The Ingress's `proxy-body-size` of `10m` (below) refuses
  larger bodies before they reach Forge.
- `X-Request-Id` is not needed: `X-GitHub-Delivery` is the request id. Each delivery is applied once,
  in the same transaction as the move: a redelivery answers `200` and changes nothing.
- Only a `pull_request` event `closed` with `merged` true counts. Once every pull request of the
  ticket's latest build run is merged, the ticket is done at `deploy`, after its post to [Slack](#slack) when
  forge has a channel, and an open `code_review` or
  `budget` gate closes as approved, decided by `github:<login>` of whoever merged. Every other event, a pull request
  no run opened, and one of a done or cancelled ticket answer `200` and change nothing. One a fix run
  replaced is only recorded as merged.
- Any error saves nothing, the delivery included, and answers `5xx`. GitHub does not redeliver on its
  own: redeliver from the App's **Advanced > Recent deliveries** page.

Without a public hook forge sees a merge by hand up to a sweep later, and otherwise works the same but
for a pull request a person opened (see **Merged by hand**). To set
the hook up, see
[The GitHub App and its webhook](#the-github-app-and-its-webhook).

**Known gap.** When the gate is approved in forge, or there is none (`R0`), forge merges each pull
request's head as it is at merge time, so a commit pushed after the review is merged unreviewed.

## Review rounds

When forge's reviewer asks for changes, forge starts a build run that fixes them, at every risk, and
nobody is asked. Checks and a new review follow, and the ticket goes on as usual once every pull request
is approved. One gate can open in between: when the fix saves new screenshots, `R1` to `R3` wait at
[`ui_check`](#check-the-ui) before the new review.

- **What is a round.** One build run that forge started because the review before it asked for changes. A
  retry of that run, a run that fixes its checks and a run that fixes a [conflict](#merge-conflicts) are not
  rounds.
- **The limit.** After `REVIEW_MAX_ROUNDS` rounds a review that still asks for changes opens a
  `code_review` gate, `R0` too, and `show_ticket` names the pull requests it refuses. With `0` the first such
  review opens it.
- **What starts the count again.** Only a person who asks for changes at a `code_review` gate, in forge
  or on GitHub. An approval whose merge then fails does not.
- **What goes to a person at once.** A review that gives a pull request a `comment`, or leaves out one that
  is not merged: forge cannot tell what to fix, so it opens the gate, also when the review asks for changes on
  another. A pull request the review lists twice gets its worst verdict, and `comment` is worse than
  `approve` but not than `request_changes`.
- **At that gate** forge starts no run by itself, not for a conflict either: the `merge_error` names the
  conflict, and the run a person asks for gets it.
- **Cost.** A round is a build run and a review run like any other: they count against the ticket's cap,
  which may open a `budget` gate first, and the monthly limit. A round held there counts once it starts.

**When you upgrade,** a ticket that already waits at `review` with no gate stays there. Start it, and its
`code_review` gate opens. The setting is read when a review ends, so a new value also applies to tickets
under way.

## Merge conflicts

While a ticket waits at a `code_review` gate, its base branch moves on. When GitHub then says that an
unmerged pull request conflicts with its base branch, forge starts a run that fixes it. The sweep that
reads the reviews reads this with them, so it costs no extra request.

- **The run.** Forge closes the gate as `changes_requested`, decided by `forge`, with the comment
  `Merge conflict: grey-mother/forge#12 conflicts with its base branch main`, and requests a build run on
  the same pull requests. Its `task` has the build entry's `conflicts`, which names only those that
  conflict and tells the agent to merge the base branch and push. Checks, review and a new gate
  follow. An approval of the old commit does not count for the new one.
- **After a failed merge too.** A merge that a conflict stops opens a `code_review` gate, `R0` too, and
  the next sweep starts the run from there. When forge knows of a conflict before it merges, it merges
  none of the ticket's pull requests.
- **What goes first.** Changes a person requested on GitHub that no run got yet decide the gate, and
  that one run gets the conflict too. A conflict goes before an approval on GitHub, as that commit
  cannot merge. A decision in forge or a merge on GitHub at the same moment holds.
- **What starts nothing.** While GitHub does not know yet, forge asks again at the next sweep. A pull
  request that is blocked, behind its base, not reviewed or whose checks run is not a conflict. Nor does
  forge start a run while one of the pull requests is closed or cannot be read.
- **The limit.** After `CONFLICTS_MAX_ROUNDS` such runs in a row the gate stays open and the
  `merge_error` says so. A decision of a person at a `code_review` gate starts the count again; a conflict
  that was fixed and came back without one counts too. The gate also stays open, and the `merge_error`
  only names the conflict, when the setting is `0`, when the ticket's pipeline copy has no `conflicts`
  wording, and at a gate that opened before the review (checks that failed or never finished) or after a
  [review that did not approve](#review-rounds), until a person approves it.
- **Cost.** It is a build run like any other: it counts against the ticket's cap, which may open a
  `budget` gate first, and the monthly limit.

**When you upgrade,** a ticket started before keeps its pipeline copy, without the wording: its
conflicts wait for a person. Add `tasks.build.conflicts` to a pipeline file of your own
(`pipeline.existingConfigMap`), or new tickets wait too. An older forge refuses a file that has it, so
roll the file back with the image. An agent that merges changes to `.github/workflows/` can only push
them when the GitHub App may write workflows.

## GitHub organizations

Forge works with one GitHub organization or with several, each with its own GitHub App. A ticket
belongs to exactly one (`organization`, see [Tickets](#tickets)), and everything forge does on
GitHub for it (reading, merging and closing its pull requests) it does as that organization's App.
The `station.requested` event and a run's instructions carry the ticket's `organization`, so
forge-controller starts the agent Job with that organization's App and no other.

- **One organization.** `GITHUB_ORG`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and, for the hook,
  `GITHUB_WEBHOOK_SECRET` (the chart: the `github-app` Secret). Nothing changes for such an install.
- **Several.** `GITHUB_APPS_DIR` is a folder with one folder per organization, named by the
  organization's login in lower case. Each holds its App as files: `app-id` and `private-key.pem`,
  and optionally `webhook-secret` and `org`, the login as GitHub spells it. The three App settings
  above are then not read. The chart mounts a Secret per organization there, see
  [Deploying with Helm](#deploying-with-helm). Two organizations may hold the same App.
- **The default organization** is `GITHUB_ORG` in both cases: a ticket submitted without an
  `organization` gets it, for good. It must be one forge has an App for. The chart takes it from
  `github.defaultOrganization` and does not install several organizations without it.

Forge reads the Apps once at startup and does not start with an organization's folder that has no
`app-id`, a key that is not one, a folder named by anything but a login, or an `org` file that
names another organization. It calls GitHub for none of this, so a wrong App ID shows only at the
first merge, as that pull request's `merge_error`.

**Upgrading.** Forge 1.6.0 added the nullable column `tickets.organization`. At
every start forge gives the tickets without one the default organization, and logs how many. A
ticket a pod of the previous version saves during the rollout has none until the next start, and
reads as the default organization meanwhile. So upgrade with the organization the tickets already
belong to as `GITHUB_ORG`, and add the others in the same or a later rollout. Only SQL can undo a
wrong one.

## Artifacts

An artifact is what a run made or uses, with its whole content: a plan's Markdown, a design, a data
set, a link, whose content is its link, or an image, such as a screenshot of a page. An agent pod
reaches only forge, so forge holds the content. The contract lives in `src/docs/swagger.yaml`
(`Artifact`, `ArtifactSummary`, `ArtifactWithTickets`, `ArtifactTicket`, `ArtifactImage`,
`CreateArtifact`, `UpdateArtifact`) and is mirrored by the types in
`src/servers/artifacts/artifacts.types.ts` and, for `ArtifactTicket`,
`src/servers/tickets/tickets.types.ts`.

- **Headers:** every artifact request needs a non-empty `X-Request-Id`.
- **Create:** `type` (`plan`, `design`, `data`, `link` or `image`), `name` (1 to 300 characters) and
  `content` (1 character to 1 MB) are required; a miss is a `400` and nothing is saved. Nothing is
  unique: the same content twice is two artifacts. The answer has the content.
- **Images:** an `image` also needs `image`, which says what it shows: its `stage` (`before` or
  `after`), its `screen` (1 to 100 characters, not only spaces) and its `size` (`desktop`, `tablet` or
  `mobile`). Two images of the same `screen` and `size` are a pair. No other type can have `image`, and
  their answers leave the key out. The content is a PNG, JPEG or WebP as a base64 data URL
  (`data:image/png;base64,...`). The 1 MB covers that text, so the file itself can be about 786 KB.
  Any other content is a `400`, on create and on edit, and so is one whose first bytes are not those of
  the format it names. That does not prove that the image is whole.
- **Edit:** `PATCH /v1/artifacts/:id` changes `name`, `content` or both (at least one), sets
  `modified` and answers the artifact with its content. `type` and `image` cannot change: a body
  with either is a `400`. An unknown id is a `404`.
- **Content:** `POST`, `PATCH` and `GET /v1/artifacts/:id` answer it. The list, a ticket's
  `artifacts`, the attach answers and a run's `result.artifacts` do not, as content can be large;
  a run's instructions do not either: their `context.ticket.artifacts` lists them, and the
  build task carries the latest plan's content.
- **Tickets:** the list and `GET /v1/artifacts/:id` answer `tickets`, the tickets that have the
  artifact, in the order it was attached to them; `[]` when none has it.
- **Created by:** `user_id` is the email of the person who created the artifact, or `*` for an agent's.
- **List:** the filters `type` and `user_id` take one value each and combine with AND. `sort`, `page`
  and `limit` work as in the tickets list.
- **MCP:** `get_artifact` answers an image as a picture, then the rest of the artifact as text without its
  `content`. `add_artifact` takes every type but `image`, as a model cannot write one out in base64.
- **Log:** the bodies of `/v1/artifacts` and `/v1/artifacts/:id` are never logged, as each can be 1 MB.
- No Kafka event.

### Artifacts on a ticket

A link between a ticket and an artifact is a row of `ticket_artifacts`. One artifact can be on many
tickets, and a ticket has at most 50 artifacts.

- **Attach:** `POST /v1/tickets/:id/artifacts` with `{ id }`. A new link answers `201` with
  the artifact, without its content, and saves the signed-in person as who attached it. An artifact the ticket already has
  answers `200` and changes nothing. A new link on a ticket with 50 artifacts is a `409`. An unknown
  ticket or artifact is a `404`. On a ticket whose risk opens no gate (`R0`), a `member` gets a `403`
  (see [Signing in and roles](#signing-in-and-roles)). The attach runs under the ticket's row lock, so
  parallel attaches cannot pass the limit.
- **Remove:** `DELETE /v1/tickets/:id/artifacts/:artifact_id` deletes the link and keeps the
  artifact; `404` when the ticket or the link does not exist, and the same `403` as an attach.
- **Delete an artifact:** `DELETE /v1/artifacts/:id` is a `409` while one or more tickets have the
  artifact. Remove it from those tickets first.
- **Delete a ticket:** its links go with it; its artifacts stay and can then be deleted.
- The ticket's status is not checked, and no Kafka event is sent. A run's instructions list the
  ticket's artifacts, without their content, in `context.ticket.artifacts`.
- **Not handled:** an artifact deleted in the middle of an attach, or attached in the middle of its
  delete, hits the foreign key and answers `500`; a retry gives the right answer.

## Deploying with Helm

The chart in `chart/forge` installs Forge on Kubernetes: a Deployment, a Service, a ServiceAccount
and a Job that applies the database migrations before every install and upgrade.

The chart installs none of its prerequisites:

- **Postgres.** A database for Forge, and a Secret in the release's namespace with its connection
  string. The user in it must be allowed to create schemas and tables, because the migrations run
  with it. URL-encode special characters in the password (`@` is `%40`, `/` is `%2F`).
- **Kafka**, unless `runQueue` is `poll`. Give the chart the broker addresses; it refuses to install
  without them. Forge connects to Kafka without TLS and without authentication.
- **The Kafka topic** `forge.station.requested`, also only with `runQueue` `kafka`. Forge does not
  create it and does not start without it.
- **The GitHub App's Secret** `github-app` (keys `app-id`, `org`, `private-key.pem`, and optionally
  `webhook-secret`): the one the agent chart already uses, with Contents and Pull requests write, and Checks,
  Commit statuses and Actions read. It
  must be in Forge's namespace; copy it when the agents run in another one. For several
  organizations set `github.organizations` and create one such Secret per organization instead,
  named `github-app-<organization>`: see [GitHub organizations](#github-organizations).
- **Sign-in.** An OpenID Connect client (see [Signing in and roles](#signing-in-and-roles)): its ID,
  the address people open forge-ui at and the first admins go into `auth`, and its secret into the
  Secret `forge-auth`, key `client-secret`. The chart refuses to install without the values, and the
  pods do not start without the Secret: on an upgrade from a chart that had no sign-in, set both first. Upgrade forge-ui right after, to
  its first version with sign-in: an older one has no sign-in page, and its proxy lets a browser reach
  the routes that need no session.

```bash
kubectl create namespace grey-mother

kubectl -n grey-mother create secret generic forge-postgres \
  --from-literal=DATABASE_URL='postgres://forge:<password>@my-postgres.db.svc:5432/forge'

kubectl -n grey-mother create secret generic forge-auth \
  --from-literal=client-secret='<client secret>'

helm install forge oci://ghcr.io/grey-mother/charts/forge \
  --namespace grey-mother \
  --set kafka.brokers=my-kafka.kafka.svc:9092 \
  --set auth.publicUrl=https://forge-ui.example.com \
  --set auth.clientId='<client id>' \
  --set 'auth.adminEmails={you@example.com}'
```

To install from a clone, name an image yourself. The chart's default is the image of its own
release, and a clone has no release:

```bash
helm install forge ./chart/forge --namespace grey-mother \
  --set image.repository=ghcr.io/grey-mother/forge/main --set image.tag=main \
  --set kafka.brokers=my-kafka.kafka.svc:9092 \
  --set auth.publicUrl=https://forge-ui.example.com \
  --set auth.clientId='<client id>' \
  --set 'auth.adminEmails={you@example.com}'
```

The settings you are most likely to change. All of them, with their defaults, are in
[chart/forge/values.yaml](chart/forge/values.yaml).

| Value                                               | Default                              | What it sets                                                                |
| --------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------- |
| `postgres.urlSecret.name`, `postgres.urlSecret.key` | `forge-postgres`, `DATABASE_URL`     | The Secret and key that hold `DATABASE_URL`.                                |
| `runQueue`                                          | `kafka`                              | `RUN_QUEUE`: `kafka` or `poll`.                                             |
| `controllerToken.secret`                            | no `name`; required with `poll`      | The `name` and `key` of the Secret that holds `CONTROLLER_TOKEN`.           |
| `kafka.brokers`                                     | none, required with `kafka`          | Broker addresses (`host:port`): a list, or one comma-separated string.      |
| `global.kafka.brokers`                              | none                                 | The same, set once for every Forge chart by an umbrella chart.              |
| `kafka.stationRequestedTopic`                       | `forge.station.requested`            | `KAFKA_STATION_REQUESTED_TOPIC`.                                            |
| `kafka.acks`                                        | `1`                                  | `KAFKA_ACKS`: `1` or `-1`.                                                  |
| `ticketKeyPrefix`                                   | `GM`                                 | `TICKET_KEY_PREFIX`.                                                        |
| `pipeline.existingConfigMap`                        | none                                 | A ConfigMap of yours with `pipeline.yaml`, mounted in place of the chart's. |
| `runs.requestedTimeoutMs`, `runs.runningTimeoutMs`  | `900000`, `3600000`                  | `RUN_REQUESTED_TIMEOUT` and `RUN_RUNNING_TIMEOUT`.                          |
| `runs.sweepIntervalMs`                              | `60000`                              | `RUN_SWEEP_INTERVAL`.                                                       |
| `runs.mergeTimeoutMs`                               | `300000`                             | `RUN_MERGE_TIMEOUT`.                                                        |
| `runs.eventsTtlDays`                                | `7`                                  | `RUN_EVENTS_TTL_DAYS`.                                                      |
| `checks.maxRounds`                                  | `2`                                  | `CHECKS_MAX_ROUNDS`.                                                        |
| `checks.timeoutMs`, `checks.graceMs`                | `3600000`, `120000`                  | `CHECKS_TIMEOUT` and `CHECKS_GRACE`.                                        |
| `conflicts.maxRounds`                               | `2`                                  | `CONFLICTS_MAX_ROUNDS`.                                                     |
| `review.maxRounds`                                  | `2`                                  | `REVIEW_MAX_ROUNDS`.                                                        |
| `budget.monthlyUsd`, `budget.ticketCapUsd`          | unset                                | `BUDGET_MONTHLY_USD` and `BUDGET_TICKET_CAP_USD`; null sets `""`: no limit. |
| `aiCredentials.keySecret`                           | no `name`: no AI plans, MCP servers  | The `name` and `key` of the Secret that holds `AI_CREDENTIALS_KEY`.         |
| `github.appSecret`                                  | `github-app`                         | The GitHub App's Secret: `GITHUB_APP_ID`, `GITHUB_ORG`, the key and secret. |
| `github.organizations`                              | `[]`                                 | Several organizations: each one's App is the Secret `<appSecret>-<login>`.  |
| `github.defaultOrganization`                        | none; required with several          | `GITHUB_ORG` when `github.organizations` is set. See the upgrade note.      |
| `github.apiUrl`                                     | `https://api.github.com`             | `GITHUB_API_URL`: `https://<host>/api/v3` on GitHub Enterprise.             |
| `slack.channel`                                     | `''`                                 | `SLACK_CHANNEL`: empty posts nothing.                                       |
| `slack.tokenSecret.name`, `slack.tokenSecret.key`   | `forge-slack`, `bot-token`           | The Secret and key that hold `SLACK_BOT_TOKEN`; read only with a channel.   |
| `dailyReport.enabled`                               | `false`                              | `DAILY_REPORT_ENABLED`: `true` posts the [daily report](#daily-report).     |
| `dailyReport.days`                                  | `[sun, mon, tue, wed, thu]`          | `DAILY_REPORT_DAYS`, as a list.                                             |
| `dailyReport.time`, `dailyReport.timeZone`          | `'17:00'`, `Asia/Jerusalem`          | `DAILY_REPORT_TIME` (keep the quotes) and `DAILY_REPORT_TIME_ZONE`.         |
| `llm.baseUrl`                                       | `http://litellm.litellm.svc:4000/v1` | `LLM_BASE_URL`: the LLM gateway of the agents.                              |
| `llm.keySecret.name`, `llm.keySecret.key`           | `litellm-agent-key`, `LLM_API_KEY`   | The Secret and key that hold `LLM_API_KEY`; the pods also start without it. |
| `llm.timeoutMs`                                     | `10000`                              | `LLM_TIMEOUT`.                                                              |
| `auth.publicUrl`, `auth.clientId`                   | none, required                       | `PUBLIC_URL` and `OIDC_CLIENT_ID`.                                          |
| `auth.adminEmails`                                  | none, required                       | `ADMIN_EMAILS`: a list, or one comma-separated string.                      |
| `auth.clientSecret.name`, `auth.clientSecret.key`   | `forge-auth`, `client-secret`        | The Secret and key that hold `OIDC_CLIENT_SECRET`.                          |
| `auth.issuerUrl`                                    | `https://accounts.google.com`        | `OIDC_ISSUER_URL`.                                                          |
| `ingress.enabled`                                   | `false`                              | `true`: expose only `POST /v1/hooks/github` (pathType `Exact`).             |
| `ingress.host`, `ingress.className`                 | none                                 | The hook's host (required when enabled) and the Ingress class.              |
| `ingress.annotations`, `ingress.tls`                | none                                 | The Ingress's annotations and TLS entries.                                  |
| `migrations.enabled`                                | `true`                               | `false`: no migration Job; run the migrations yourself before each rollout. |
| `networkPolicy.enabled`                             | `false`                              | `true`: a NetworkPolicy lets only the peers below into port 3000.           |
| `networkPolicy.agents`                              | the agent chart's pods               | The agent pods' `namespaceSelector` and `podSelector`.                      |
| `networkPolicy.ui`                                  | none                                 | forge-ui's nginx pods' `namespaceSelector` and `podSelector`.               |
| `networkPolicy.ingressController`                   | none                                 | The ingress controller's pods; used only with `ingress.enabled`.            |
| `networkPolicy.extraIngress`                        | `[]`                                 | More NetworkPolicy ingress rules, e.g. for Prometheus.                      |
| `logLevel`                                          | `info`                               | `LOG_LEVEL`.                                                                |
| `replicaCount`                                      | `1`                                  | Number of API pods.                                                         |
| `shutdown.delayMs`, `shutdown.timeoutMs`            | `5000`, `30000`                      | `SERVER_SHUTDOWN_DELAY` and `SERVER_SHUTDOWN_TIMEOUT`.                      |
| `extraEnv`                                          | `[]`                                 | More environment variables for the API only, as Kubernetes `env` entries.   |
| `migrations.extraEnv`                               | `[]`                                 | More environment variables for the migration Job only, e.g. `PGSSLMODE`.    |
| `resources`                                         | 100m CPU, 128Mi to 384Mi             | The container's requests and limits.                                        |

How the chart runs Forge:

- **Migrations.** A Job runs `node dist/integrations/postgres/migrate.js` from the new image before
  Helm installs or upgrades anything else, so the pods of the previous version still serve
  meanwhile. A migration must therefore work with the previous version's code. When the Job fails,
  the install or upgrade stops and the Job stays: `kubectl logs job/<release>-migrate` says why.
  `helm rollback` does not undo a migration. The Job gets only `DATABASE_URL` and `LOG_LEVEL`
  (and `migrations.extraEnv`): not the Kafka settings, not the GitHub App's key, not `extraEnv`.
  Upgrading from a chart whose Job took `extraEnv`: copy the database variables there (such as
  `PGSSLMODE`) to `migrations.extraEnv` first, or the Job fails.
- **Pipeline.** The chart renders its `pipeline.yaml` into the ConfigMap `<release>-pipeline` and
  mounts that one file at `/etc/forge/pipeline.yaml`. The pods carry its sha256 as the
  `checksum/pipeline` annotation, so an upgrade that changes the file restarts them. With
  `pipeline.existingConfigMap` the chart renders no ConfigMap and no checksum, and mounts yours
  (key `pipeline.yaml`): restart the pods yourself after you change it. Forge does not start on a
  missing or invalid file, so a bad one keeps the old pods serving. See
  [Pipeline config](#pipeline-config).
- **Probes.** Readiness asks `/health`, so a pod that cannot reach Postgres gets no requests.
  Liveness only checks that the port answers, so a Postgres outage does not restart the pods.
- **Security.** The pod runs as a non-root user with a read-only file system and no Kubernetes API
  token.
- **Only the hook is exposed.** People reach the API through forge-ui, and the run routes have no
  auth, so the chart serves them inside the cluster only. The optional Ingress (off by default)
  routes the one exact path `/v1/hooks/github`, which checks its own signature. Keep forge's port
  off every other Ingress, LoadBalancer or NodePort: anyone who reaches it can read a run's
  prompt and report on it.

**When you add a variable to `src/helpers/env.ts`, add it to `forge.env` in
`chart/forge/templates/_helpers.tpl` in the same pull request,** and to the
[Environment variables](#environment-variables) table and `.env.example`. The chart sets every
variable, the optional ones too, so its values are what runs. Add it to `forge.migrateEnv` only when
the migration script reads it. CI checks this (`chart:lint`), and that the Ingress and the
NetworkPolicy are off by default, the Ingress routes only the hook, the migrate Job gets only
`DATABASE_URL` and `LOG_LEVEL`, and the pipeline is mounted from the chart's ConfigMap or from
`pipeline.existingConfigMap`.

### NetworkPolicy

Inside the cluster, any pod can reach forge's port by default. `networkPolicy.enabled=true` adds a
NetworkPolicy that lets in only:

- the agent pods (`networkPolicy.agents`; by default, pods labelled `app.kubernetes.io/name: agent`
  in the release's namespace), which read their run, the token of its [AI plan](#ai-plans) and its
  [MCP servers](#mcp-servers-of-the-agents),
- forge-controller (`networkPolicy.controller`; by default, pods labelled
  `app.kubernetes.io/name: forge-controller` in the release's namespace), which reads the budget, and
  a ticket before it starts a Job,
- forge-ui's nginx (`networkPolicy.ui`),
- the ingress controller (`networkPolicy.ingressController`), only when `ingress.enabled`, so
  GitHub's deliveries reach the hook. It is then required: the install fails without it,
- whatever `networkPolicy.extraIngress` adds, such as Prometheus scraping `/metrics`.

Each peer is a `namespaceSelector` and a `podSelector`. An empty `namespaceSelector` means the
release's namespace. A peer with both selectors empty is skipped, because an empty selector would
match every pod; enabling the policy with no peer at all fails the install. Outbound traffic is not
limited.

With the hook's Ingress on ingress-nginx, for example:

```bash
helm upgrade forge oci://ghcr.io/grey-mother/charts/forge --namespace grey-mother --reset-then-reuse-values \
  --set networkPolicy.enabled=true \
  --set 'networkPolicy.ui.podSelector.matchLabels.app\.kubernetes\.io/name=forge-ui' \
  --set 'networkPolicy.ingressController.namespaceSelector.matchLabels.kubernetes\.io/metadata\.name=ingress-nginx' \
  --set 'networkPolicy.ingressController.podSelector.matchLabels.app\.kubernetes\.io/name=ingress-nginx'
```

Without the hook's Ingress, leave out the two `ingressController` lines.

`--reset-then-reuse-values` (Helm 3.14 or later) keeps your values and takes the new chart's
defaults: `--reuse-values` fails on a release installed from an older chart that lacks a value.

**The LLM gateway's own policy:** forge reads the list of models from the gateway. If LiteLLM has a
NetworkPolicy that admits only the agent pods, it has to admit forge's pods too
(`app.kubernetes.io/name: forge`), on the gateway's port (4000 by default). Until it does,
`GET /v1/models` says that the gateway did not answer.

**It works only with a network plugin (CNI) that enforces NetworkPolicy,** such as Calico or
Cilium; with any other, the policy is accepted and does nothing. Most enforcing CNIs still let the
kubelet's readiness and liveness probes through, but not all: check yours, or a pod never becomes
ready.

### The GitHub App and its webhook

Forge uses the GitHub App the agents already use. The webhook is optional: Forge asks GitHub about
pull requests merged by hand every `RUN_SWEEP_INTERVAL` ms. To hear of them at once:

1. In the App's settings, turn **Webhook** on. Set the URL to `https://<host>/v1/hooks/github`, the
   content type to `application/json`, and a secret. Subscribe to **Pull request** events.
2. Add the secret to the `github-app` Secret as `webhook-secret`, then restart Forge (or upgrade):
   ```bash
   kubectl -n grey-mother patch secret github-app \
     -p '{"stringData":{"webhook-secret":"<the secret>"}}'
   ```
   Without that key Forge still starts, and answers every delivery `401`.
   With several organizations, do both steps for each organization's App, with the same URL and
   its own secret in its own Secret, `github-app-<organization>`.
3. Enable the Ingress. ingress-nginx refuses bodies over 1 MB by default; Forge takes up to 10 MB:
   ```bash
   helm upgrade forge oci://ghcr.io/grey-mother/charts/forge --namespace grey-mother --reset-then-reuse-values \
     --set ingress.enabled=true --set ingress.host=forge.example.com --set ingress.className=nginx \
     --set-string 'ingress.annotations.nginx\.ingress\.kubernetes\.io/proxy-body-size=10m'
   ```

Branch protection blocks Forge's merge like anyone's: a rule that requires a review, or required
status checks still pending when review ends. The merge then fails, and a `code_review` gate opens
for a person. Approving a gate is not a review on GitHub, so a rule that requires a review fails
the merge of every ticket, an approved `code_review` gate included, until the pull request is
approved on GitHub or the App is on the rule's bypass list. The steps are in
[grey-mother's README](https://github.com/Grey-Mother/grey-mother#letting-the-github-app-merge).
The bypass also lets an `R0` ticket merge with no person, into that repository even when only the
plan chose it, so do it only where that is fine.

GitHub does not redeliver a failed delivery on its own. Redeliver it from the App's **Advanced >
Recent deliveries** page; Forge applies each delivery once.

A release publishes the chart with the release's version, next to the image with the same version
as its tag: chart `1.2.3` runs image `tags:1.2.3` unless you set `image.tag`
(see [release:tag](#releasetag)).

## Environment variables

Validated in `src/helpers/env.ts` using [envalid](https://github.com/af/envalid), which sets every
setting's type and bounds. The defaults live in `EnvDefaults` in `src/helpers/constants.ts`. The typed `env` object is inferred directly from
the validators, so there is no separate interface to keep in sync.

Ten settings are required, four of them only with sign-in on and `KAFKA_HOST` only with
`RUN_QUEUE=kafka`. Every other one is optional, and its default is the Helm chart's value.
Two optional ones become required with another setting: `CONTROLLER_TOKEN` with `RUN_QUEUE=poll`, and
`AI_CREDENTIALS_KEY` with an empty `LLM_BASE_URL`, as nothing else could then pay for a run.
A missing required setting or an invalid value makes the process print a report naming it and exit
at import time. Values come from the environment or from a `.env` file: `./loadEnv.sh local` writes
the local one (see below); every other install starts from [.env.example](.env.example).

| Setting                         | Required | Default                              | Bounds                                                         | Purpose                                                                                                                                                                                             |
| ------------------------------- | -------- | ------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | required | none                                 | any string                                                     | Postgres connection string.                                                                                                                                                                         |
| `KAFKA_HOST`                    | required | none                                 | any string                                                     | Kafka broker addresses, comma-separated `host:port`. Not read, and not required, with `RUN_QUEUE=poll`.                                                                                             |
| `GITHUB_APP_ID`                 | required | none                                 | any string                                                     | The GitHub App forge merges and closes pull requests with: the one the agents use. Not read, and not required, with `GITHUB_APPS_DIR`.                                                              |
| `GITHUB_ORG`                    | required | none                                 | a GitHub login: up to 39 letters, digits and dashes            | The organization (or user) the App is installed on. With `GITHUB_APPS_DIR`, the default one: that of a ticket that names none.                                                                      |
| `GITHUB_APP_PRIVATE_KEY`        | required | none                                 | any string                                                     | The App's private key: a PEM (newlines or `\n`) or the PEM base64-encoded, as `.env` holds it so `source` and docker `--env-file` both read it. Not read, and not required, with `GITHUB_APPS_DIR`. |
| `PIPELINE_CONFIG_PATH`          | required | none                                 | a file path                                                    | The pipeline file, read once at startup (see [Pipeline config](#pipeline-config)). Forge does not start when it is missing or invalid.                                                              |
| `PUBLIC_URL`                    | required | none                                 | an https URL; http on `localhost` or when `CLUSTER` is `local` | The address people open forge-ui at. The sign-in comes back to `<PUBLIC_URL>/api/v1/auth/callback`.                                                                                                 |
| `OIDC_CLIENT_ID`                | required | none                                 | any string                                                     | The client of the sign-in provider.                                                                                                                                                                 |
| `OIDC_CLIENT_SECRET`            | required | none                                 | any string                                                     | That client's secret.                                                                                                                                                                               |
| `ADMIN_EMAILS`                  | required | none                                 | emails, comma-separated                                        | People who become admins when they sign in (see [Signing in and roles](#signing-in-and-roles)).                                                                                                     |
| `CLUSTER`                       | optional | `production`                         | any string                                                     | `local` allows plain http for `GITHUB_API_URL`, `OIDC_ISSUER_URL` and `PUBLIC_URL`, `AUTH_DISABLED`, and a `RUN_SWEEP_INTERVAL` from `500`.                                                         |
| `LOG_LEVEL`                     | optional | `info`                               | a pino level: `trace` to `fatal`, `silent`                     | Pino log verbosity: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent` for none.                                                                                                       |
| `APP_NAME`                      | optional | `forge`                              | any string                                                     | Service name in logs.                                                                                                                                                                               |
| `PORT`                          | optional | `3000`                               | whole number                                                   | HTTP server port.                                                                                                                                                                                   |
| `HTTP_TIMEOUT`                  | optional | `30000`                              | number                                                         | Timeout of outbound HTTP requests (ms).                                                                                                                                                             |
| `SERVER_KEEP_ALIVE_TIMEOUT`     | optional | `60000`                              | whole number                                                   | Node server keep-alive timeout (ms).                                                                                                                                                                |
| `SERVER_SHUTDOWN_DELAY`         | optional | `5000`                               | whole number                                                   | How long the server keeps serving after SIGTERM, before it shuts down (ms).                                                                                                                         |
| `SERVER_SHUTDOWN_TIMEOUT`       | optional | `30000`                              | whole number                                                   | How long the shutdown waits for open requests (ms).                                                                                                                                                 |
| `EXIT_ON_PROCESS_ERROR`         | optional | `false`                              | `true` or `false`                                              | Exit on `unhandledRejection` / `uncaughtException`. `false` logs only.                                                                                                                              |
| `DATABASE_STATEMENT_TIMEOUT`    | optional | `10000`                              | whole number                                                   | Postgres cancels a statement of the API that runs longer (ms). Migrations have no such limit.                                                                                                       |
| `RUN_QUEUE`                     | optional | `kafka`                              | `kafka` or `poll`                                              | How forge-controller learns which runs to start: `kafka`, from the topic; `poll`, it asks forge, which then uses no Kafka.                                                                          |
| `CONTROLLER_TOKEN`              | optional | unset                                | at least 32 characters (`openssl rand -hex 32`)                | The secret forge-controller sends to forge with `RUN_QUEUE=poll`, which requires it. Not used with `kafka`.                                                                                         |
| `KAFKA_ACKS`                    | optional | `1`                                  | `1` or `-1`                                                    | `1`: the partition's leader confirms a message. `-1`: all in-sync replicas confirm it. `0` is rejected: it confirms nothing.                                                                        |
| `KAFKA_STATION_REQUESTED_TOPIC` | optional | `forge.station.requested`            | any string                                                     | Topic of the `station.requested` event. It must exist: forge does not start without it.                                                                                                             |
| `TICKET_KEY_PREFIX`             | optional | `GM`                                 | 2 to 10 capital letters                                        | Prefix of ticket keys, as in `GM-123`.                                                                                                                                                              |
| `RUN_SWEEP_INTERVAL`            | optional | `60000`                              | whole number, `1000` (`500` when `local`) to `2147483647`      | How often forge fails runs that timed out, and reads merges, reviews and checks from GitHub (ms).                                                                                                   |
| `RUN_REQUESTED_TIMEOUT`         | optional | `900000`                             | whole number, `60000` to `2147483647`                          | A run still `requested` this long is failed (ms).                                                                                                                                                   |
| `RUN_RUNNING_TIMEOUT`           | optional | `3600000`                            | whole number, `3300000` to `2147483647`                        | A run still `running` this long is failed (ms). At least the agent Job's 55-minute deadline.                                                                                                        |
| `RUN_MERGE_TIMEOUT`             | optional | `300000`                             | whole number, `60000` to `2147483647`                          | A ticket still waiting for its merge this long after it last moved is merged again by the sweep (ms).                                                                                               |
| `RUN_EVENTS_TTL_DAYS`           | optional | `7`                                  | whole number, `1` to `365`                                     | The sweep deletes what an agent did in a run, its log, this many days after it happened.                                                                                                            |
| `CHECKS_MAX_ROUNDS`             | optional | `2`                                  | whole number, `0` to `10`                                      | How many build runs in a row may fix failed checks before a person decides. `0` turns them off.                                                                                                     |
| `CHECKS_TIMEOUT`                | optional | `3600000`                            | whole number, `60000` to `2147483647`                          | Checks not finished this long after the build ended wait for a person (ms).                                                                                                                         |
| `CHECKS_GRACE`                  | optional | `120000`                             | whole number, `0` to `2147483647`                              | Checks are first read this long after the build ended, as GitHub takes a moment to start them (ms).                                                                                                 |
| `CONFLICTS_MAX_ROUNDS`          | optional | `2`                                  | whole number, `0` to `10`                                      | How many build runs in a row may fix [merge conflicts](#merge-conflicts) before a person decides. `0` turns them off.                                                                               |
| `REVIEW_MAX_ROUNDS`             | optional | `2`                                  | whole number, `0` to `10`                                      | How many build runs may fix what forge's [reviewer asks to change](#review-rounds) before a person decides. `0` turns them off.                                                                     |
| `GITHUB_API_URL`                | optional | `https://api.github.com`             | an https URL; http when `CLUSTER` is `local`                   | `https://<host>/api/v3` on GitHub Enterprise.                                                                                                                                                       |
| `GITHUB_WEBHOOK_SECRET`         | optional | unset                                | any string                                                     | The App's webhook secret. While it is unset or empty, `POST /v1/hooks/github` answers 401. Not read with `GITHUB_APPS_DIR`.                                                                         |
| `GITHUB_APPS_DIR`               | optional | unset                                | a folder path                                                  | Several organizations: a folder per organization with its App's files. See [GitHub organizations](#github-organizations).                                                                           |
| `BUDGET_MONTHLY_USD`            | optional | unset                                | a number, `0` or more                                          | The spend allowed per UTC calendar month (US dollars). Unset, there is no limit; `0` allows none. See [Budget](#budget).                                                                            |
| `BUDGET_TICKET_CAP_USD`         | optional | unset                                | a number, `0` or more                                          | Per-ticket limit (USD); past it runs wait at a `budget` gate. Unset: none; `0` holds every run, a new ticket's first too. See [Budget](#budget)                                                     |
| `AI_CREDENTIALS_KEY`            | optional | unset                                | 64 hex characters (`openssl rand -hex 32`)                     | Encrypts the tokens of [AI plans](#ai-plans) and [MCP servers](#mcp-servers-of-the-agents). Unset: both are off, LiteLLM pays for every run. Required without a gateway.                            |
| `SLACK_CHANNEL`                 | optional | unset                                | a channel's name without the `#`, or its ID                    | Where forge posts merged tickets. Unset or empty: nowhere. See [Slack](#slack).                                                                                                                     |
| `SLACK_BOT_TOKEN`               | optional | unset                                | any string                                                     | The bot token of the Slack app forge posts as. Required with `SLACK_CHANNEL`.                                                                                                                       |
| `SLACK_API_URL`                 | optional | `https://slack.com/api`              | an https URL; http when `CLUSTER` is `local`                   | Slack's API; a fake one in tests.                                                                                                                                                                   |
| `DAILY_REPORT_ENABLED`          | optional | `false`                              | `true` or `false`                                              | `true`: post the [daily report](#daily-report) to `SLACK_CHANNEL`. Without a channel nothing is posted.                                                                                             |
| `DAILY_REPORT_DAYS`             | optional | `sun,mon,tue,wed,thu`                | `sun` to `sat`, comma-separated, each once                     | The days the report is posted on.                                                                                                                                                                   |
| `DAILY_REPORT_TIME`             | optional | `17:00`                              | `HH:MM`, 24 hours                                              | When it is posted, by the clock of `DAILY_REPORT_TIME_ZONE`.                                                                                                                                        |
| `DAILY_REPORT_TIME_ZONE`        | optional | `Asia/Jerusalem`                     | a time zone of the IANA database                               | The time zone of the days and the time. Daylight saving is followed.                                                                                                                                |
| `LLM_BASE_URL`                  | optional | `http://litellm.litellm.svc:4000/v1` | a URL, or empty                                                | The gateway of the agents, which lists the [models](#models-and-effort). Left out: the default. **Set but empty: there is none**, only AI plans pay for runs.                                       |
| `LLM_API_KEY`                   | optional | unset                                | any string                                                     | A key of that gateway. Unset or empty: no model can be saved for an agent, and `GET /v1/models` says why.                                                                                           |
| `LLM_TIMEOUT`                   | optional | `10000`                              | whole number, `1000` to `2147483647`                           | How long forge waits for the gateway's list of models (ms).                                                                                                                                         |
| `OIDC_ISSUER_URL`               | optional | `https://accounts.google.com`        | an https URL; http when `CLUSTER` is `local`                   | The sign-in provider, any with OpenID Connect discovery.                                                                                                                                            |
| `AUTH_DISABLED`                 | optional | `false`                              | `true` (only when `CLUSTER` is `local`) or `false`             | `true`: no sign-in, every request acts as an admin. The four sign-in settings above are then not needed.                                                                                            |

Notes:

- `2147483647` is the longest delay a Node timer keeps; a longer one would run after 1 ms.
- Unknown environment variables are ignored rather than rejected, so `loadEnv.sh` can write extras
  such as `HOST_IP`, `APP_URL`, and `KAFKAJS_NO_PARTITIONER_WARNING` without touching the schema.
- The migration script reads only `DATABASE_URL` and `LOG_LEVEL` (see
  [Database and migrations](#database-and-migrations)).

## Working with loadEnv.sh

`./loadEnv.sh local` writes the `.env` of a local run against `pnpm devstack`. It is local only:
any other argument fails. Every other install starts from [.env.example](.env.example).

What it does:

- Deletes the old `.env` and writes a fresh one.
- Writes the local values that differ from the defaults: `CLUSTER=local`, port `4500`, the
  devstack's Postgres and Kafka, log level `debug`, 1 ms shutdown timings and a 0.5 s sweep.
- Writes fake GitHub App settings with a throwaway key, and points `GITHUB_API_URL` at the fake
  GitHub the integration tests serve. Never put a real key here.
- Turns sign-in off with `AUTH_DISABLED=true`.
- Points `PIPELINE_CONFIG_PATH` at the repo's `chart/forge/pipeline.yaml`.
- Sets `BUDGET_TICKET_CAP_USD=1000`, which the integration tests take a ticket past to open a
  `budget` gate; no other test's runs cost that much.
- Writes a few settings at their defaults, because `pnpm devstack` or the integration tests read
  them from `.env`, plus `HOST_IP` and `APP_URL` for the tests.

`setv KEY=VALUE` exports, echoes and writes one variable to `.env`.

## Getting started

Prerequisites:

- Node.js 26+
- pnpm (this repo uses pnpm as its package manager). Node 26 no longer ships Corepack, so install it first: `npm install -g corepack && corepack enable` — it picks up the pinned version from `package.json` (`packageManager`). Alternatively install pnpm globally: `npm install -g pnpm`.
- Docker, for the devstack.

From a fresh clone:

```bash
pnpm install --frozen-lockfile
./loadEnv.sh local # writes .env
pnpm devstack      # Postgres and Kafka, the topic, and the migrations; reads .env
pnpm start         # or pnpm start:debug, which restarts on changes
curl http://localhost:4500/health
```

## Developer experience

### Local dependencies (devstack)

This repo includes a small devstack that spins up common dependencies via Docker Compose. Current services:

- Kafka (broker) on `localhost:9092`, with the `forge.station.requested` topic created. The app connects to it on boot and fails to start if the topic is missing, unless `RUN_QUEUE=poll`.
- Kafka UI on `http://localhost:8080`; not started with `--app-image`, as no test uses it
- Postgres on `localhost:5432` (db `forge`, user/password `postgres`)

Prerequisites:

- Docker Desktop or Docker Engine + docker compose plugin

Usage:

```bash
# Start all services
pnpm devstack
```

Notes:

- The compose file lives at `scripts/dependencies/docker-compose.yaml`.
- `pnpm devstack` also applies the database migrations once Postgres is ready.
- `pnpm devstack --app-image <image>` also starts forge from that image, once per integration test
  worker (see [Testing](#testing)).

### Testing:

```bash
# Unit tests
pnpm unit-tests

# Integration tests: need the devstack and a running app, since they go through the API and Postgres
./loadEnv.sh local
pnpm devstack
pnpm start # in another terminal
pnpm integration-tests
```

In CI the integration test files run in parallel, one forge per test worker.
`pnpm devstack --app-image <image>` starts the forges, each with its own port, database,
`station.requested` topic and fake GitHub address, and waits until all of them are healthy. It writes
these settings to `.env.worker-<id>`, which the forge and its test worker both read on top of `.env`.
Vitest runs as many workers as there are such files.

- **Change the number** with `FORGES` in `scripts/devstack.sh`, up to 10. Nothing else sets it.
- **Without `--app-image`**, as above, there is one worker, against the forge you start.
- **In parallel locally:** use `pnpm devstack --app-image <image>` and do not start a forge yourself.
  A plain `pnpm devstack` goes back to one worker; first remove the forge containers still running
  (`forge`, `forge-2` and so on), as the first one has the port of `pnpm start`.
- **A test that fails only in parallel** shares state with another file. Give it its own; do not retry it.

### Postman

`scripts/postman/` holds a Postman collection that walks a ticket through the state machine by hand, at any risk level: you play the agent pod and the person at the gates. See [its README](scripts/postman/README.md).

### Linting & formatting:

```bash
pnpm lint
pnpm lint:fix
pnpm prettier:check
pnpm prettier:write
```

`pnpm install` also installs git hooks ([lefthook](https://lefthook.dev), see `lefthook.yml`): pre-commit runs eslint/prettier with auto-fix on staged files, pre-push runs `pnpm type-check`. Skip once with `--no-verify`, or for a shell session with `LEFTHOOK=0`.

## CI and releases

Everything runs on GitHub-hosted runners and needs no secrets: images go to the GitHub Container
Registry (`ghcr.io`) using the built-in `GITHUB_TOKEN`.

| Workflow           | File            | Runs on                    | What it does                                                           |
| ------------------ | --------------- | -------------------------- | ---------------------------------------------------------------------- |
| `🌱 deploy:branch` | `branches.yaml` | every branch push          | lint, outdated, tests, image build, integration tests                  |
| `📦 release:tag`   | `tags.yaml`     | manual run on `main`       | picks the next version, tags it, releases the main image and the chart |
| `🗑️ delete:branch` | `cleanup.yaml`  | a branch is deleted/merged | removes that branch's image from the registry                          |

### deploy:branch

| Job                          | Branches       | Notes                                                                                                      |
| ---------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------- |
| `lint`                       | all but `main` | `pnpm lint`, `prettier:check`, `type-check`                                                                |
| `outdated`                   | all but `main` | Advisory. Fails when an update exists inside the `package.json` ranges                                     |
| `tests:unit`                 | all            | `pnpm unit-tests`                                                                                          |
| `build:amd64`, `build:arm64` | all            | Builds the `Dockerfile` on a native runner per architecture                                                |
| `build:merge`                | all            | Joins both builds under one multi-arch tag and prints its platforms                                        |
| `tests:integration`          | all            | Starts the devstack and one forge per test worker, all from the image just built, then runs the test files |
| `chart:lint`                 | all            | Lints and renders the Helm chart, and checks it sets every variable in `env.ts`                            |

`lint`, `outdated` and `tests:unit` run on their own and block no other job. `tests:integration` waits
only for the builds, so it still runs when one of those three fails; the run as a whole is red either
way.

Only one run per branch is active at a time, so an older build can never finish last and overwrite a
newer image: a new push cancels the branch's running one, and on `main` runs queue instead.
`tests:integration` runs the image by digest, so it always tests the image its own run built.

Images are named after the branch that built them:

- a branch: `ghcr.io/<owner>/<repo>/branches:<branch-slug>`. The slug is the lowercased name plus a
  hash of the original, so two branches never share a tag: `feat/Add_Thing` becomes
  `feat-add-thing-cd12a21d`
- `main`: `ghcr.io/<owner>/<repo>/main:main`
- a release: `ghcr.io/<owner>/<repo>/tags:<version>`, such as `tags:1.2.3`

They are listed under **Packages** in the repository sidebar; each tag's "OS / Arch" tab shows
`linux/amd64` and `linux/arm64`. The end of the `build:merge` log shows the same, or check from a
terminal:

```bash
docker buildx imagetools inspect ghcr.io/<owner>/<repo>/branches:<branch-slug>
```

### delete:branch

Runs when a branch is deleted, which includes the automatic deletion after a merged PR. It removes
`branches:<branch-slug>` and any untagged leftovers of earlier pushes that are more than an hour old.
GitHub runs it from the copy of the workflow on `main`.

### release:tag

Run it from the Actions tab on `main`, once the `main` build has passed. It needs no input and
stops before releasing anything when the `deploy:branch` run of the commit it would release has not
passed, because the release image is that run's image.

[semantic-release](https://semantic-release.gitbook.io) (configured in `.releaserc.yaml`) reads the
commits since the last tag and picks the next version (`fix:` → patch, `feat:` → minor, breaking
change → major). With no `feat:` or `fix:` commit since the last tag the run fails and releases
nothing, so PR titles must follow [Conventional Commits](https://www.conventionalcommits.org).

One release, one version everywhere. For `1.2.3`:

| What                       | Where                                                                |
| -------------------------- | -------------------------------------------------------------------- |
| git tag and GitHub release | `v1.2.3`, on the released commit                                     |
| image                      | `ghcr.io/<owner>/<repo>/tags:1.2.3`, the `main` image retagged       |
| Helm chart                 | `oci://ghcr.io/<owner>/charts/forge`, version and appVersion `1.2.3` |

A release commits nothing to `main`. The `version` in `package.json` is not the released one and
nothing in Forge reads it; the git tag is. `chart/forge/Chart.yaml` keeps `0.0.0` in git, and the
version is set when the chart is packaged.

### Repository settings

The workflows expect a few things that live in the GitHub settings, not in this repo:

- **Automatically delete head branches** (General), so merged branches trigger `delete:branch`.
- **Required status checks** on `main` (Rules → Rulesets): `lint`, `tests:unit`, `tests:integration`,
  `build:amd64`, `build:arm64`, `build:merge`.
- **Package visibility** (each package's own settings page): a package is private when a workflow
  first creates it. Make `charts/forge` and `forge/tags` public after the first release, or run
  `helm registry login ghcr.io` before installing and give the cluster a pull secret
  (`imagePullSecrets`).
- **Dependabot security updates** off (Advanced Security): Dependabot pushes get a read-only token, so
  their `build` jobs cannot push an image. Alerts can stay on.
- The workflows run on pushes to this repository only, so a pull request from a fork runs no checks.

## Docker image

The `Dockerfile` builds on `node:26-slim` in two stages: a builder that installs and compiles, and a
runtime that carries only production dependencies, `dist/` and the SQL migrations.

Node 25+ images no longer ship Corepack, so the builder installs it with npm before `corepack enable`.

## Database and migrations

Postgres via [drizzle](https://orm.drizzle.team) (`src/integrations/postgres`). Import the client and
its type from the folder: `import { Pg, Postgres } from './integrations/postgres'`. Models receive
the `Postgres` instance through their constructor. Timestamps are stored as epoch ms.

Tables are defined in `postgres.definitions.ts`; row types come from them in `postgres.types.ts`.

| Table              | Holds                                                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tickets`          | One row per ticket                                                                                                                                                                               | `key` is unique. No foreign keys to projects yet. `organization` is a GitHub login in lower case (a CHECK), null only until forge's next start fills it. `pipeline` (jsonb) is the resolved pipeline the ticket was created under. `parent_id` references `tickets.id`, `ON DELETE SET NULL`; with `part_number` it makes the ticket a task of an epic. The pair is unique, and a CHECK refuses a parent without a number from 1. |
| `runs`             | One row per run (attempt of a station), its id the `run_id`: its `station`, `status`, `output`, `reason`, job name, model, token counts, `cost_usd` (`numeric(12, 6)`), `started` and `finished` | `ticket_id` references `tickets.id`, `ON DELETE SET NULL`; `ticket_key` keeps the ticket's key. Unique on (`ticket_id`, `station`, `attempt`), and on `ticket_id` for open runs. Indexed on `finished`.                                                                                                                                                                                                                           |
| `run_events`       | One row per thing a run's agent did: a `step`, a `tool` call or an `error`, with a short `text`                                                                                                  | Primary key (`run_id`, `seq`). `run_id` references `runs.id`, `ON DELETE CASCADE`. Indexed on `created`: the sweep deletes the old ones.                                                                                                                                                                                                                                                                                          |
| `gates`            | One row per human decision point on a ticket                                                                                                                                                     | `ticket_id` references `tickets.id`, `ON DELETE CASCADE`. Indexed on (`ticket_id`, `kind`, `status`, `created`).                                                                                                                                                                                                                                                                                                                  |
| `users`            | One row per person who was invited or is in `ADMIN_EMAILS`: `email`, `nickname`, `role`, `status` and the provider's `subject`                                                                   | `email` is unique, in lower case (a CHECK).                                                                                                                                                                                                                                                                                                                                                                                       |
| `sessions`         | One row per signed-in browser                                                                                                                                                                    | `id` is the sha256 of the cookie's token. `user_id` references `users.id`, `ON DELETE CASCADE`. Expired rows go at the next sign-in.                                                                                                                                                                                                                                                                                              |
| `oauth_records`    | What `oidc-provider` keeps of the sign-ins of AI clients: a `Grant` is a connected app, the other kinds are its codes and tokens and the sign-ins under way                                      | The key is `kind` and `hash`, the sha256 of the code or token, which is stored nowhere. `user_id` references `users.id`, `ON DELETE CASCADE`. Expired rows go when an app next gets or renews a token.                                                                                                                                                                                                                            |
| `api_tokens`       | One row per personal token: its `name`, `access`, `expires` and `last_used`                                                                                                                      | `hash`, the sha256 of the token, is unique. `user_id` references `users.id`, `ON DELETE CASCADE`, and is indexed. Rows that expired over 30 days ago go when their owner creates another.                                                                                                                                                                                                                                         |
| `ai_credentials`   | One row per person and AI provider: the encrypted token (`secret`), its `problem` and when a run last had it (`last_failed`)                                                                     | Primary key (`user_id`, `provider`). `user_id` references `users.id`, `ON DELETE CASCADE`; removing a person deletes theirs too. See [AI plans](#ai-plans).                                                                                                                                                                                                                                                                       |
| `mcp_servers`      | One row per MCP server of the agents: its `name`, `url` and header, the encrypted token (`secret`), and which runs get it (`enabled`, `organizations`, `stations`)                               | `name` is unique. CHECKs refuse no station, an organization not in lower case, and an `auth_header` that does not fit `auth_type`. See [MCP servers of the agents](#mcp-servers-of-the-agents).                                                                                                                                                                                                                                   |
| `model_settings`   | One row per agent an admin saved a `model` or an `effort` for, with who saved it last (`modified_by`) and when                                                                                   | `agent` is the primary key: the agent's name in the pipeline. A row with neither value is deleted. See [Models and effort](#models-and-effort).                                                                                                                                                                                                                                                                                   |
| `artifacts`        | One row per artifact                                                                                                                                                                             |                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ticket_waits`     | One row per link between a ticket and one it waits for, and who set it                                                                                                                           | Primary key (`ticket_id`, `waits_for_id`). Both reference `tickets.id`, `ON DELETE CASCADE`. Indexed on `waits_for_id`. A CHECK refuses a ticket that waits for itself.                                                                                                                                                                                                                                                           |
| `ticket_artifacts` | One row per link between a ticket and an artifact                                                                                                                                                | Primary key (`ticket_id`, `artifact_id`). `ticket_id` is `ON DELETE CASCADE`; `artifact_id` has no cascade. Indexed on `artifact_id`.                                                                                                                                                                                                                                                                                             |
| `daily_reports`    | One row per day a [daily report](#daily-report) was due: its `status` (`retry`, `posting`, `posted`, `empty` or `failed`) and the `reason` of a failure                                          | `day` is the primary key: the date in `DAILY_REPORT_TIME_ZONE`. The report covers the time after `covered_from`, up to `covered_until`. `claimed` is when a pod last started to post it.                                                                                                                                                                                                                                          |

The `tickets_key_seq` sequence gives each ticket key its number.

Deleting a ticket is a hard delete of its row, under its lock; `gates.ticket_id`,
`pull_requests.ticket_id`, `ticket_artifacts.ticket_id` and both columns of `ticket_waits` are
`ON DELETE CASCADE`, so its gate, pull request and link rows go in the same statement. Its `runs`
rows stay, so the month's spend never drops:
an open run ends `failed` and every run loses its `output` and `reason` first, then `runs.ticket_id` is
`ON DELETE SET NULL` and `runs.ticket_key` keeps its key. A deleted ticket's key number is not reused.
`tickets.parent_id` is `ON DELETE SET NULL` too: the tasks of a deleted epic stay, as ordinary tickets.
Deleting a task that is not `done` first sets `start_by_hand` on the epic's other tasks that waited for it,
in the same transaction, as without their link they would look ready to start.

Enum-like columns (`type`, `status`, `origin`, `priority`, `risk_level`, station names, gate `kind`
and `status`) are `text`; the allowed values are enforced by the OpenAPI contract.

To change the schema:

1. Add or change tables in `src/integrations/postgres/postgres.definitions.ts`.
2. Generate the SQL migration (written to `src/integrations/postgres/migrations`):

   ```bash
   pnpm db:generate --name <what_changed>
   ```

3. Review the generated SQL and commit it together with `migrations/meta/`. Never edit a migration
   that has already been deployed; add a new one instead.
4. Apply it locally:

   ```bash
   pnpm migrate
   ```

How migrations run:

- **Local and CI integration tests:** `pnpm devstack` applies them after Postgres is ready, with
  `--app-image` to each worker's database.
- **Deployments:** run `node dist/integrations/postgres/migrate.js` from the app image before each
  rollout (for example as a pre-deploy hook). It exits non-zero when a migration fails. It needs
  only `DATABASE_URL`; `LOG_LEVEL` is optional (default `info`). The Helm chart does this with a
  Job, see [Deploying with Helm](#deploying-with-helm).
- Applied migrations are tracked in `drizzle.__drizzle_migrations`, so each one runs once.

### The squashed `0000_init`

`0000_init` creates the whole schema. It replaces the migrations `0000` to `0013` of forge 1.7.0, and
keeps the journal timestamp (`when`) of `0013`, which is all drizzle compares. So:

- **A new database** gets the schema from `0000_init`.
- **A database on forge 1.7.0** skips it and keeps its data. Nothing to do.
- **An older database** fails at `CREATE SEQUENCE`, and nothing changes. Upgrade it to forge 1.7.0
  first (that version's README has the steps for `0009_single_runs_table`), or empty it.

To empty a database, dropping the tables is not enough: the `tickets_key_seq` sequence and
`drizzle.__drizzle_migrations` stay. As the database's owner or a superuser, with `<app_user>` the user
in `DATABASE_URL`:

```sql
DROP SCHEMA public CASCADE;
CREATE SCHEMA public AUTHORIZATION <app_user>;
DROP SCHEMA IF EXISTS drizzle CASCADE;
```

Then run the migrations (the Helm Job, or `pnpm migrate` locally). Locally,
`docker exec postgres psql -U postgres -d forge -c '…'` runs them on the devstack's `forge` database.

The migrations after it start at `0001`.

## OpenAPI validation

Requests to ticket and artifact routes are validated by `openapi-validator-middleware` using `src/docs/swagger.yaml`. The file is hand-written and is the source of truth for the HTTP contract: change it first, then the types and handlers.

## Graceful shutdown

The server installs SIGINT/SIGTERM handlers and will:

- Delay shutdown by `SERVER_SHUTDOWN_DELAY` ms
- Stop receiving connections
- Ask clients to close connections
- Force-exit after `SERVER_SHUTDOWN_TIMEOUT` ms if needed

## Process-level errors

`src/app.ts` installs handlers for the two events Node raises when an error escapes the app —
`unhandledRejection` and `uncaughtException`. Both log at `fatal`; `EXIT_ON_PROCESS_ERROR` decides
what happens next.

- `false` (default) — log and keep running. A lone rejected promise leaves the rest of the process
  intact, and taking the whole service down for one is worse than logging it.
- `true` — log, then exit with code `1` so the orchestrator restarts on clean state. Worth
  considering because of `uncaughtException`: a throw can unwind out of the middle of a library's
  synchronous state transition, leaving a long-lived client in a state its author never planned for.

Either way, alert on the `fatal` log line.

## Metrics

`GET /metrics` exposes Prometheus metrics. The latency histograms can't read above the largest
bucket, which is 0.5s by default. If routes regularly take longer, pass `durationBuckets` to the
metrics middleware in `src/app.ts`.

## Project structure

```
src/
  app.ts                 # Build Koa app, register middlewares & routes
  index.ts               # Bootstrap server & graceful shutdown
  helpers/
    env.ts               # Typed env loader/validator
    logger.ts            # Pino logger
    secrets.ts           # Tokens: made, hashed, or encrypted with AI_CREDENTIALS_KEY; the codes of a run
    graceful-shutdown.ts # Graceful shutdown handler
  integrations/
    postgres/            # Pg client, table definitions, migrate script, SQL migrations
    github/              # The GitHub App of each organization (github.apps.ts) and the client that calls GitHub as one (github.client.ts), and the summary read from a pull request (github.summary.ts)
    kafka/               # Kafka producer
    oidc/                # OpenID Connect client for sign-in
    oauth/               # Forge as the sign-in server of AI clients (oidc-provider)
    slack/               # Slack client, the messages of a merged ticket and a done epic, and the daily report
    llm/                 # Client of the LLM gateway, which lists its Claude models
  middlewares/           # Error handler, logging, context (assign ctx.context), swagger validator, identity (who is signed in), challenge (tells an AI client where to sign in), allow (role checks), ticket-by-id, paginate
  servers/
    health/              # /health
    tickets/             # /v1/tickets (create, list, getById, deleteById, run instructions and reports): routes, controller, service, model, types
    pipeline/            # /v1/pipeline, with the saving of an agent's model and effort, and loading pipeline.yaml at boot: routes, controller, service, types
    models/              # /v1/models, the effort levels, and the model and effort of each agent: routes, controller, service, model, types
    organizations/       # /v1/organizations, the GitHub organizations forge has an App for: routes, controller, types
    auth/                # /v1/auth (sign in, sign out): routes, controller, service, model, types
    tokens/              # /v1/users/me/tokens (personal tokens): routes, controller, service, model, types
    oauth/               # /oauth and /v1/oauth (AI clients sign in, a person allows them): routes, controller, service, model, types
    mcp/                 # /mcp, the MCP server: routes, tools (mcp.server.ts), client of forge's own API, types
    users/               # /v1/users (me, list, invite, change access): routes, controller, service, model, types
    ai-credentials/      # /v1/users/me/ai-credentials and /v1/users/:id/ai-credentials (AI plans): routes, controller, service, model, types
    mcp-servers/         # /v1/mcp-servers (the MCP servers of the agents): routes, controller, service, model, types
    artifacts/           # /v1/artifacts (create, list, getById, deleteById): routes, controller, service, model, types
    budget/              # /v1/budget, the month's spend against its limits, and the sweep's hold rule: routes, controller, service, model, types
    reports/             # The daily report to Slack: when it is due, what it holds, one post a day: service, model, types
    stats/               # /v1/stats, the last 14 days in numbers: routes, controller, service, model, types
  docs/swagger.yaml      # OpenAPI spec
drizzle.config.ts         # drizzle-kit config (schema + migrations paths)
chart/forge/             # Helm chart, with pipeline.yaml: the pipeline it deploys
.releaserc.yaml          # semantic-release config, used by the release:tag workflow
loadEnv.sh               # Local .env generator (with setv)
.env.example             # Every setting, for any other install
```
